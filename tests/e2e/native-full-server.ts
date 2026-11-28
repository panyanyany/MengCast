import { openStaticNativeFixture } from './static-native-fixture'
import { runPairedBrowserServer } from './paired-browser-server'

// 资源由具体fixture持有；双来源runner共用进程取消、排空和退出状态。
await runPairedBrowserServer({ label: 'Native', artifactDirectory: '.tmp/native-full-browser', openFixture: openStaticNativeFixture })
