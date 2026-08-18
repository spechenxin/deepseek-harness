/**
 * 积木 v0.1 · 分域插件（jimu-domain）
 *
 * 积木核心规则的第一块砖：「目标既定 → 分域」。
 * 模型把任务拆解为有序域计划（每域 = 职责 + 验收标准），提交给「人」确认；
 * 确认前不执行任何域。确认结果落账为持久事件 `domain/plan`（可审计、可回放）。
 *
 * 机制参照 plan-mode（@deepseek-ai/dsh-plan-mode）：
 * - 工具执行期只挂 pending，落账延迟到下一个 agent/pre-step（step 边界，
 *   避免 open turn 内 Session.append 的 publication 再入）。
 * - 人裁决走 ctx.userQuestions.ask（plan-review 呈现意图，二选一）。
 */

import { Context, Service } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { UserQuestionError } from '@deepseek-ai/dsh-user-questions'
import type { Session } from '@deepseek-ai/dsh-session'
// Type-only edge: resolves ctx.systemPrompt for the guidance section.
import type {} from '@deepseek-ai/dsh-system-prompt'

/** 一个域 = 子 agent 的工作范围。 */
export interface Domain {
  /** 序号（从 1 起，定执行顺序）。 */
  seq: number
  /** 域名称。 */
  name: string
  /** 该域的职责范围（做什么）。 */
  scope: string
  /** 验收标准（干什么算干完）。 */
  acceptance: string
  /** 规则区：该域 agent 必须遵守的约束提示词（可选，v0.2 起由编排器作为 persona 注入）。 */
  rules?: string
}

/** `domain/plan` 持久事件载荷。 */
export interface DomainPlanData {
  /** 原任务描述。 */
  task: string
  /** 有序域列表。 */
  domains: Domain[]
  /** 人裁决结果：proposed=人未裁决（直接说话绕过了面板）｜approved｜rejected。 */
  status: 'proposed' | 'approved' | 'rejected'
  /** rejected 时人的反馈。 */
  feedback?: string
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * 一次域计划的终态落账（每域计划最多一条，落账即终态）。
     * 由 jimu-domain 在计划提交人确认后的下一个 step 边界追加。
     * @mode emit
     */
    'domain/plan': DomainPlanData
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    jimuDomain: JimuDomainController
  }
}

const PLAN_REVIEW_ID = 'jimu-domain-review'
const APPROVE_LABEL = '确认执行'
const REVISE_LABEL = '修改计划'

/**
 * 把域列表格式化为给人看的 markdown 摘要（问询面板 detail + 工具卡片共用）。
 */
function formatPlan(task: string, domains: Domain[]): string {
  const lines = [`# 域计划：${task}`, '']
  for (const d of domains) {
    lines.push(`## ${d.seq}. ${d.name}`)
    lines.push(`- 职责：${d.scope}`)
    lines.push(`- 验收：${d.acceptance}`)
    lines.push('')
  }
  return lines.join('\n')
}

/** 校验域列表：非空、序号从 1 连续、字段齐全。 */
function validateDomains(domains: Domain[]): void {
  if (domains.length === 0) throw new Error('domain_plan requires at least one domain')
  for (let i = 0; i < domains.length; i++) {
    const d = domains[i]
    if (d === undefined) throw new Error(`domain_plan domain ${i + 1} is undefined`)
    if (d.seq !== i + 1) throw new Error(`domain_plan domain seq must be contiguous from 1, got seq=${d.seq} at index ${i}`)
    for (const field of ['name', 'scope', 'acceptance'] as const) {
      if (typeof d[field] !== 'string' || d[field].trim() === '') {
        throw new Error(`domain_plan domain ${d.seq} has empty ${field}`)
      }
    }
  }
}

/**
 * `ctx.jimuDomain`：分域计划控制器。
 * 工具执行期挂 pending，下一个 agent/pre-step 落账（参照 plan-mode 的边界落账模式）。
 */
export class JimuDomainController extends Service {
  static inject = ['tools', 'systemPrompt']

  private readonly pendingPlans = new WeakMap<Session, DomainPlanData>()

  constructor(ctx: Context) {
    super(ctx, 'jimuDomain')

    // 引导段：目标既定 → 分域。措辞克制，多步任务才调用。
    ctx.systemPrompt.section({
      name: 'jimu:domain-policy',
      order: 30,
      text: () => '当任务需要多个有依赖的步骤才能完成时，先用 domain_plan 工具把它拆解为有序的域计划（每个域写明职责范围和验收标准），提交给用户确认。用户确认前不要执行任何域。用户确认后，按域序号逐一执行：完成一个域再进入下一个域。',
    })

    // step 边界落账：把 pending 计划追加为持久事件（参照 plan-mode 的边界落账模式）。
    // reject / abort 时不落账，pending 保留到下一个被接受的 step。
    ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
      const decision = await next()
      const pending = this.pendingPlans.get(agent.session)
      if (pending === undefined || decision.kind === 'reject' || signal.aborted) return decision
      try {
        agent.session.append('domain/plan', pending)
      } catch (error) {
        ctx.logger.warn('jimu-domain: failed to append domain plan at step boundary: %o', error)
        return decision
      }
      this.pendingPlans.delete(agent.session)
      return decision
    })

    ctx.tools.register(defineTool({
      name: 'domain_plan',
      description:
        '把任务拆解为有序的域计划并提交用户确认。只在任务需要多个有依赖的步骤时使用。'
        + '每个域 = 一个子任务的工作范围，必须写明职责范围（scope）和验收标准（acceptance）。'
        + '域按 seq 从小到大依次执行。用户确认前不执行任何域。',
      parameters: {
        task: { type: 'string', required: true, description: '原任务的一句话描述。' },
        domains: {
          type: 'array',
          required: true,
          description: '有序域列表，seq 从 1 连续递增，表示执行顺序。',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              seq: { type: 'number', required: true, description: '域序号，从 1 开始连续递增。' },
              name: { type: 'string', required: true, description: '域名称。' },
              scope: { type: 'string', required: true, description: '该域的职责范围：只做什么。' },
              acceptance: { type: 'string', required: true, description: '验收标准：干什么算干完。' },
              rules: { type: 'string', description: '该域 agent 必须遵守的约束提示词（可选，如"所有数字必须标注来源"）。' },
            },
          },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            approved: { type: 'boolean', required: true },
            status: { type: 'string', required: true },
          },
        },
        render: () => [{ type: 'text', text: '域计划已确认，按域序号逐一执行。' }],
      },
      execute: async (args, exec) => {
        const agent = exec.agent
        if (agent === undefined) throw new Error('domain_plan requires a calling agent (no session)')
        const domains = args.domains as Domain[]
        validateDomains(domains)

        const plan: DomainPlanData = { task: args.task, domains, status: 'proposed' }
        this.pendingPlans.set(agent.session, plan)

        const interaction = ctx.get('userQuestions')
        if (interaction === undefined) {
          this.pendingPlans.delete(agent.session)
          throw new Error('no user-questions channel is available to confirm the domain plan')
        }

        const answer = await interaction.ask({
          questions: [{
            id: PLAN_REVIEW_ID,
            header: '积木 · 域计划确认',
            question: '确认这个域计划并开始执行？',
            detail: formatPlan(args.task, domains),
            options: [
              { label: APPROVE_LABEL, description: '按域序号逐一执行。' },
              { label: REVISE_LABEL, description: '计划需要修改，反馈会返回给模型。' },
            ],
            intent: { kind: 'plan-review', approve: APPROVE_LABEL },
          }],
          agent,
          signal: exec.signal,
        }).catch((cause: unknown) => {
          // 人直接说话绕过了面板：计划保持 proposed 落账，模型停下等消息。
          if (cause instanceof UserQuestionError && cause.code === 'ASK_CANCELLED') {
            throw new Error('The user dismissed the domain plan review to speak instead; '
              + 'stop here and wait for their message. The plan was recorded as proposed.')
          }
          throw cause
        })

        const item = answer.answers.filter(entry => entry.id === PLAN_REVIEW_ID)
        const selected = item.length === 1 ? item[0] : undefined
        if (selected?.selected.length === 1 && selected.selected[0] === APPROVE_LABEL && selected.custom === undefined) {
          plan.status = 'approved'
          return { approved: true, status: 'approved' }
        }
        plan.status = 'rejected'
        plan.feedback = selected?.custom ?? ''
        throw new Error(plan.feedback === ''
          ? 'The user chose to revise the domain plan; revise it and submit again.'
          : `The user chose to revise the domain plan; their feedback: ${plan.feedback}`)
      },
      presentCall: (args) => {
        const domains = args.domains as Domain[]
        return {
          card: 'generic',
          title: '域计划',
          kind: 'other',
          content: [{ type: 'text', text: formatPlan(String(args.task), domains) }],
        }
      },
      presentResult: (_args, result) => ({
        card: 'generic',
        title: '域计划 · 已确认',
        content: result.content,
      }),
    }))
  }
}

export default JimuDomainController
