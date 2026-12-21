// Type-level regressions for the vendored seam declarations, checked by
// `npx tsc -p suite/tsconfig.json` (the suite job). latch has no TypeScript
// compiler, so the declarations it ships are type-checked here.
import type { checkReceiptAnswer } from '../seam/v1/ts/decode.mjs'

type ReceiptAnswer = Parameters<typeof checkReceiptAnswer>[0]

// receipt_answer names each asked operation once, in receipts, pending or missing.
export const withPending: ReceiptAnswer = {
  type: 'receipt_answer',
  query_id: 'q-1',
  receipts: [],
  pending: ['op-1'],
  missing: [],
}

// @ts-expect-error pending is required: without it decode.mjs would throw at runtime.
export const withoutPending: ReceiptAnswer = { type: 'receipt_answer', query_id: 'q-1', receipts: [], missing: [] }
