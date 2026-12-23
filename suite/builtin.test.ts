// The shared suite against Relay's built-in provider. Build it first:
// cargo build --example provider
import { BuiltinProvider } from './builtin.ts'
import { sharedSuite } from './suite.ts'

sharedSuite(() => new BuiltinProvider())
