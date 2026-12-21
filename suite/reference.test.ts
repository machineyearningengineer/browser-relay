// The shared suite against the TypeScript reference provider, with and
// without seam.money. G adds the built-in provider and D2 latch, each with
// its own ProviderUnderTest.
import { ReferenceProvider } from './reference.ts'
import { sharedSuite } from './suite.ts'

sharedSuite(() => new ReferenceProvider())
sharedSuite(() => Object.assign(new ReferenceProvider(['seam.core', 'seam.provider']), { name: 'reference without seam.money' }))
