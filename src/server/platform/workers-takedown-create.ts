import { createTakedown as create, type TakedownCreateDependencies } from '../takedown'
import { notifyTakedownCreated } from './workers-notifications'
import { createD1TakedownCreateStore } from './database/takedown-create-store'

type Tail<T extends unknown[]> = T extends [unknown, ...infer R] ? R : never
/** Workers只装配持久化和提交后通知，定位及回执资格由共用服务决定。 */
export function createTakedown(source: Env | TakedownCreateDependencies, ...args: Tail<Parameters<typeof create>>) {
  const deps = 'store' in source ? source : {
    store: createD1TakedownCreateStore(source.DB), notify: report => notifyTakedownCreated(source, report),
  } satisfies TakedownCreateDependencies
  return create(deps, ...args)
}
