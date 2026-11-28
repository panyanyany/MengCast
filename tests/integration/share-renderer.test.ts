import { shareRendererContract } from './share-renderer-contract'

// 两个真实数据库适配共用资格/HTTP边界，不以render回调冒Start产物水合。
for (const backend of ['d1', 'postgres'] as const) shareRendererContract(backend)
