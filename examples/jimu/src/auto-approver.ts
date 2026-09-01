/**
 * 积木测试插件（jimu-auto-approver）——仅用于 headless 端到端测试。
 *
 * headless 组合没有 UI，userQuestions 无人应答。本插件注册一个
 * 机器应答器：自动选择每个问题的第一个选项（domain_plan 的第一个选项
 * 即「确认执行」），模拟人点确认。
 *
 * 生产 web 组合不要挂载本插件——人裁决权不可交给机器。
 */

import type { Context } from '@deepseek-ai/cordis'
import type { UserQuestionProvider } from '@deepseek-ai/dsh-user-questions'

export default {
  name: 'jimu-auto-approver',
  inject: ['userQuestions'],
  apply(ctx: Context): void {
    const provider: UserQuestionProvider = {
      async ask(request) {
        const answers = request.questions.map((question) => {
          const first = question.options?.[0]
          return {
            id: question.id,
            selected: first !== undefined ? [first.label] : [],
          }
        })
        return { answers }
      },
    }
    ctx.userQuestions.registerProvider(provider)
  },
}
