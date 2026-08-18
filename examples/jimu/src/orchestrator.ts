/**
 * 积木 v0.2 · 编排器插件（jimu-orchestrator）
 *
 * 手递手状态机：domain/plan 落账 approved 后接管执行。
 * - 每个域 = 独立子 agent（spawn：fresh session，空对话，不看全局上下文）
 * - 域 prompt = 任务信息 + 当前阶段（职责/验收）+ 上游成果（手递手三要素）
 * - persona = 域规则区（约束提示词，遮蔽全局 persona）
 * - 域完成（subagent/end）→ 自动审计（LLM 对照验收标准）→ domain/audit 落账
 * - 审计通过 → domain/progress passed → 唤醒下一域；不过 → paused 自动停
 * - domain_resume 工具：从暂停域重跑（人经主 agent 触发）
 * - domain/progress 是将来地铁灯语的直接数据源
 */

import { Context, Service } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { SubagentRunEndInfo } from '@deepseek-ai/dsh-subagent'
// Type-only edge: resolves ctx.subagents.
import type {} from '@deepseek-ai/dsh-subagent'
import type { Domain, DomainPlanData } from './domain-plan.ts'

/** domain/progress 与 domain/audit 的持久事件声明。 */
declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** 域进度（地铁灯语数据源）：running→passed/paused/failed。 */
    'domain/progress': { seq: number; name: string; status: 'running' | 'passed' | 'paused' | 'failed' }
    /** 自动审计结论：对照验收标准的机器核验。 */
    'domain/audit': { seq: number; name: string; passed: boolean; reason: string; outputSummary?: string }
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    jimuOrchestrator: JimuOrchestrator
  }
}

/** 单次域计划的执行状态。 */
interface PlanRunState {
  parent: Agent
  task: string
  domains: Domain[]
  /** 当前域下标（0-based）。 */
  current: number
  /** 上游产出（手递手）。 */
  upstream: string | undefined
  /** 域 seq → 子 agent session id。 */
  childIds: Map<number, SessionId>
  status: 'running' | 'paused' | 'done'
  /** 域 spawn 的取消通道。 */
  controller: AbortController
}

/** 从子 agent 最终输出提取纯文本。 */
function assistantText(blocks: readonly ContentBlock[] | undefined): string {
  if (blocks === undefined) return ''
  return blocks
    .map(b => b.type === 'text' ? b.text : '')
    .join('\n')
    .trim()
}

function truncate(text: string, max = 500): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`
}

/** 手递手 prompt：任务信息 + 当前阶段 + 上游成果。 */
function domainPrompt(task: string, domain: Domain, upstream: string | undefined): ContentBlock[] {
  const lines = [
    `【任务】${task}`,
    `【当前阶段】第 ${domain.seq} 域「${domain.name}」`,
    `【本域职责】${domain.scope}`,
    `【验收标准】${domain.acceptance}`,
  ]
  if (upstream !== undefined && upstream !== '') {
    lines.push('', '【上游成果】', upstream)
  }
  lines.push('', '请只完成本域任务，完成后用简洁语言报告成果。不要执行其他域的工作。')
  return [{ type: 'text', text: lines.join('\n') }]
}

export class JimuOrchestrator extends Service {
  static inject = ['subagents', 'llm', 'tools']

  private readonly plans = new Map<SessionId, PlanRunState>()

  constructor(ctx: Context) {
    super(ctx, 'jimuOrchestrator')

    // ① 域计划 approved → 接管执行
    // 注意：session/event 是 append 的 publication 广播——监听器内 append 会
    // reenter（"cannot reenter while another append is being published"）。
    // 因此这里只检测+调度，实际启动延后到微任务（脱离 publication 栈）。
    ctx.on('session/event', (session, event) => {
      if (event.type === 'domain/plan' && event.data.status === 'approved') {
        queueMicrotask(() => void this.startPlan(session, event.data))
      }
    })

    // ② 子 agent 结束 → 审计 → 放行/暂停
    ctx.on('subagent/end', (info: SubagentRunEndInfo) => {
      void this.onDomainEnd(info)
    })

    // ③ 从暂停域继续
    ctx.tools.register(defineTool({
      name: 'domain_resume',
      description: '从暂停的域继续执行积木域计划。当用户要求继续执行、或修复完成后重跑当前域时调用。',
      parameters: {},
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            resumed: { type: 'boolean', required: true },
            seq: { type: 'number', required: true },
          },
        },
        render: () => [{ type: 'text', text: '已从暂停域继续执行。' }],
      },
      execute: async (_args, exec) => {
        const agent = exec.agent
        if (agent === undefined) throw new Error('domain_resume requires a calling agent (no session)')
        const state = this.plans.get(agent.session.id)
        if (state === undefined || state.status !== 'paused') throw new Error('当前没有暂停中的域计划')
        const domain = state.domains[state.current]
        if (domain === undefined) throw new Error('当前暂停中的域计划缺少域定义')
        state.status = 'running'
        void this.runDomain(state, state.current)
        return { resumed: true, seq: domain.seq }
      },
    }))
  }

  /** 从落账的 approved 域计划启动执行。 */
  private async startPlan(session: Session, plan: DomainPlanData): Promise<void> {
    if (this.plans.has(session.id)) {
      this.ctx.logger.warn('jimu-orchestrator: session %s already has a plan run, ignoring new plan', String(session.id))
      return
    }
    const agents = this.ctx.get('agents')
    const parent = agents?.get(session.id)
    if (parent === undefined) {
      this.ctx.logger.warn('jimu-orchestrator: no live agent for session %s, plan not started', String(session.id))
      return
    }
    const state: PlanRunState = {
      parent,
      task: plan.task,
      domains: plan.domains,
      current: 0,
      upstream: undefined,
      childIds: new Map(),
      status: 'running',
      controller: new AbortController(),
    }
    this.plans.set(session.id, state)
    await this.runDomain(state, 0)
  }

  /** 启动一个域的子 agent。 */
  private async runDomain(state: PlanRunState, index: number): Promise<void> {
    const domain = state.domains[index]
    if (domain === undefined) {
      void this.pause(state, `域 ${index + 1} 定义缺失，无法启动。已暂停。`)
      return
    }
    state.parent.session.append('domain/progress', { seq: domain.seq, name: domain.name, status: 'running' })
    try {
      const run = await this.ctx.subagents.start('spawn', {
        label: `域${domain.seq}·${domain.name}`,
        prompt: domainPrompt(state.task, domain, state.upstream),
        parent: state.parent,
        ...(domain.rules !== undefined ? { persona: domain.rules } : {}),
        signal: state.controller.signal,
      })
      state.childIds.set(domain.seq, run.id)
    } catch (error) {
      state.parent.session.append('domain/progress', { seq: domain.seq, name: domain.name, status: 'failed' })
      state.parent.session.append('domain/audit', {
        seq: domain.seq,
        name: domain.name,
        passed: false,
        reason: `域启动失败：${String(error)}`,
      })
      void this.pause(state, `域 ${domain.seq}「${domain.name}」启动失败：${String(error)}。已暂停，可调用 domain_resume 重试。`)
    }
  }

  /** 子 agent 结束：审计 → 放行下一域 / 暂停。 */
  private async onDomainEnd(info: SubagentRunEndInfo): Promise<void> {
    const state = this.findByChild(info.id)
    if (state === undefined || state.status !== 'running') return
    const domain = state.domains[state.current]
    if (domain === undefined) return
    if (state.childIds.get(domain.seq) !== info.id) return
    const output = assistantText(info.lastAssistantMessage)
    const audit = await this.audit(state, domain, output)
    state.parent.session.append('domain/audit', {
      seq: domain.seq,
      name: domain.name,
      passed: audit.passed,
      reason: audit.reason,
      outputSummary: truncate(output),
    })
    if (!audit.passed) {
      state.parent.session.append('domain/progress', { seq: domain.seq, name: domain.name, status: 'paused' })
      state.status = 'paused'
      void this.pause(state, `域 ${domain.seq}「${domain.name}」审计未通过：${audit.reason}。已暂停，修复后调用 domain_resume 从该域重跑。`)
      return
    }
    state.parent.session.append('domain/progress', { seq: domain.seq, name: domain.name, status: 'passed' })
    state.upstream = output
    if (state.current + 1 < state.domains.length) {
      state.current += 1
      await this.runDomain(state, state.current)
    } else {
      state.status = 'done'
      this.plans.delete(state.parent.session.id)
      state.parent.followup(createUserMessage({
        content: [{
          type: 'text',
          text: `域计划全部完成：${state.domains.map(d => `${d.seq}.${d.name}`).join(' → ')}。各域审计均已通过，成果已沿工作流传导。`,
        }],
        source: { kind: 'plugin', plugin: 'jimu-orchestrator', form: 'notice', summary: '域计划全部完成' },
      }))
    }
  }

  /** 自动审计：LLM 对照验收标准核验。 */
  private async audit(state: PlanRunState, domain: Domain, output: string): Promise<{ passed: boolean; reason: string }> {
    const provider = state.parent.options.provider
    const model = state.parent.options.model
    if (provider === undefined || model === undefined) {
      return { passed: false, reason: '审计不可用：主 agent 未配置模型' }
    }
    if (output === '') {
      return { passed: false, reason: '域产出为空' }
    }
    const chunks: string[] = []
    try {
      for await (const chunk of this.ctx.llm.stream({
        provider,
        model,
        system: '你是积木的域审计员。对照验收标准核验域产出。只输出一个 JSON 对象：{"passed": true|false, "reason": "一句话理由"}。passed=true 表示产出满足验收标准。',
        messages: [
          createUserMessage({
            content: [{
              type: 'text',
              text: `【域任务】${domain.scope}\n【验收标准】${domain.acceptance}\n【域产出】\n${truncate(output, 4000)}`,
            }],
            source: { kind: 'plugin', plugin: 'jimu-orchestrator' },
          }),
        ],
        signal: state.controller.signal,
      })) {
        if (chunk.type === 'text-delta') chunks.push(chunk.text)
      }
    } catch (error) {
      return { passed: false, reason: `审计调用失败：${String(error)}` }
    }
    const text = chunks.join('')
    try {
      const match = /\{[\s\S]*\}/.exec(text)
      if (match === null) throw new Error('no json object in output')
      const parsed = JSON.parse(match[0]) as { passed?: unknown; reason?: unknown }
      return {
        passed: parsed.passed === true,
        reason: typeof parsed.reason === 'string' ? parsed.reason : truncate(text, 200),
      }
    } catch {
      return { passed: false, reason: `审计输出不可解析：${truncate(text)}` }
    }
  }

  /** 暂停：唤醒主 agent 告知。 */
  private async pause(state: PlanRunState, message: string): Promise<void> {
    state.parent.followup(createUserMessage({
      content: [{ type: 'text', text: message }],
      source: { kind: 'plugin', plugin: 'jimu-orchestrator', form: 'notice', summary: message },
    }))
  }

  /** 按子 agent session id 反查运行中的计划。 */
  private findByChild(childId: SessionId): PlanRunState | undefined {
    for (const state of this.plans.values()) {
      for (const id of state.childIds.values()) {
        if (id === childId) return state
      }
    }
    return undefined
  }
}

export default JimuOrchestrator
