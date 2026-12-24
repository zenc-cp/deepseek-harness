// @vitest-environment jsdom

import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import type { TurnReceipt } from '../src/client/contract/turn-receipt.ts'
import { en } from '../src/client/locale.ts'
import { TurnTimingPanel } from '../src/client/chat/TurnTimingPanel.tsx'

const t = makeTranslate(en, commonEn)

afterEach(cleanup)

const receipt: TurnReceipt = {
  status: 'completed', partial: false, wholeMs: 15_981, steps: 3, retries: 0, firstTokenMs: 6_248, answerTextMs: 15_759,
  modelMs: 15_903, toolMs: 20, otherMs: 58,
  calls: { requested: 2, discovery: 2, returned: 2, denied: 0, notStarted: 0, error: 0, unknown: 0 },
}

describe('TurnTimingPanel', () => {
  it('shows elapsed time and opens the detailed timing dialog', () => {
    const view = render(<TurnTimingPanel receipt={receipt} t={t} />)
    const trigger = view.getByRole('button')
    expect(trigger.textContent).toBe('16s')
    expect(trigger.getAttribute('aria-haspopup')).toBe('dialog')
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(view.queryByRole('dialog')).toBeNull()

    fireEvent.click(trigger)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    const dialog = view.getByRole('dialog')
    expect(dialog.getAttribute('aria-label')).toBe('Turn timing')
    expect(dialog.parentElement).toBe(document.body)
    const details = dialog.querySelector('[data-turn-timing-details]') as HTMLElement
    expect(details.textContent).toContain('Model steps3')
    expect(details.textContent).toContain('Tool request to result0s (0%)')
    expect(details.textContent).toContain('Tool calls2')
    expect(details.textContent).toContain('First answer text15.8s')
  })

  it('closes on Escape and on an outside pointerdown without stacking dialogs', () => {
    const view = render(<TurnTimingPanel receipt={receipt} t={t} />)
    fireEvent.click(view.getByRole('button'))
    expect(view.getByRole('dialog')).toBeTruthy()

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(view.queryByRole('dialog')).toBeNull()

    fireEvent.click(view.getByRole('button'))
    expect(view.getByRole('dialog')).toBeTruthy()
    fireEvent.pointerDown(document.body)
    expect(view.queryByRole('dialog')).toBeNull()
    expect(view.queryAllByRole('dialog')).toHaveLength(0)
  })

  it('withholds unknown elapsed time and marks incomplete evidence', () => {
    const partial: TurnReceipt = { ...receipt, status: 'interrupted', partial: true, wholeMs: null, steps: 2,
      modelMs: null, toolMs: null, otherMs: null, answerTextMs: null,
      calls: { requested: 1, discovery: 0, returned: 0, denied: 0, notStarted: 1, error: 0, unknown: 1 },
    }
    const view = render(<TurnTimingPanel receipt={partial} t={t} />)
    expect(view.getByRole('button').textContent).toBe('Timing unavailable')
    fireEvent.click(view.getByRole('button'))
    expect(view.getByRole('dialog').textContent).toContain('The loaded evidence is incomplete')
    expect(view.getByRole('dialog').textContent).not.toContain('First answer text')
  })

  it('shows the retries row when retries occurred and withholds shares of a zero-length turn', () => {
    const zero: TurnReceipt = { ...receipt, wholeMs: 0, steps: 1, retries: 2, firstTokenMs: 0, answerTextMs: 0,
      modelMs: 0, toolMs: 0, otherMs: 0,
      calls: { requested: 0, discovery: 0, returned: 0, denied: 0, notStarted: 0, error: 0, unknown: 0 },
    }
    const view = render(<TurnTimingPanel receipt={zero} t={t} />)
    expect(view.getByRole('button').textContent).toBe('0s')
    fireEvent.click(view.getByRole('button'))
    const text = view.getByRole('dialog').textContent ?? ''
    expect(text).toContain('Retries2')
    expect(text).toContain('Model step windows0s (—)')
    expect(text).toContain('Tool request to result0s (—)')
  })
})
