// The shared suite against latch. Run it with latch.check.ts, which also
// checks which cases latch skips.
import { LatchProvider } from './latch.ts'
import { sharedSuite } from './suite.ts'

sharedSuite(() => new LatchProvider())
