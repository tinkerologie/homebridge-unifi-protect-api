import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { AUDIO_LABEL, cameraToggles, defaultFor, ensureConfig, HKSV_LABEL, NEEDS_RESTART, PACKAGE_LABEL, QUALITY_OPTIONS, RECORDING_OPTIONS, TALKBACK_LABEL } from '../homebridge-ui/public/config-ops.js'
import { renderBadge, renderDetail, renderDeviceList, renderQualitySelect, renderRecordingSelect, renderTabs, renderToggle } from '../homebridge-ui/public/ui-render.js'
import { FakeElement, makeDoc } from './support/fake-dom.js'

const doc = makeDoc()

const DEVICES = [
  {
    id: 'a',
    name: 'Doorbell',
    type: 'camera',
    hasSpeaker: true,
    hasMic: true,
    hasPackageCamera: true,
  },
  {
    id: 'b',
    name: 'Backyard',
    type: 'camera',
    hasSpeaker: false,
    hasMic: true,
    hasPackageCamera: false,
  },
  {
    id: 'c',
    name: 'Ding Dong',
    type: 'chime',
    hasSpeaker: false,
    hasMic: false,
    hasPackageCamera: false,
  },
]

describe('renderTabs', () => {
  it('builds a tablist of real buttons with one selected', () => {
    const { tablist, panes } = renderTabs(doc, [
      'Connection',
      'Defaults',
      'Devices',
      'Help',
    ]) as unknown as {
      tablist: FakeElement
      panes: FakeElement[]
    }
    expect(tablist.attributes.role).toBe('tablist')
    expect(tablist.children.every(c => (c as FakeElement).tagName === 'BUTTON')).toBe(true)
    expect((tablist.children as FakeElement[]).filter(c => c.attributes['aria-selected'] === 'true')).toHaveLength(1)
    expect(panes).toHaveLength(4)
  })

  it('wraps arrow-key navigation at both ends', () => {
    const { tablist, select } = renderTabs(doc, ['A', 'B', 'C']) as unknown as {
      tablist: FakeElement
      select: (index: number) => void
    }
    select(0)
    ;(tablist.children[0] as FakeElement).dispatch('keydown', { key: 'ArrowLeft' })
    expect((tablist.children[2] as FakeElement).attributes['aria-selected']).toBe('true')
    ;(tablist.children[2] as FakeElement).dispatch('keydown', { key: 'ArrowRight' })
    expect((tablist.children[0] as FakeElement).attributes['aria-selected']).toBe('true')
  })

  // Found by driving the real UI: arrows worked, Home/End did nothing. The
  // WAI-ARIA tabs pattern lists them as optional, but with four tabs they are
  // the difference between one keystroke and three.
  it('jumps to the first and last tab on Home and End', () => {
    const { tablist, select } = renderTabs(doc, ['A', 'B', 'C', 'D']) as unknown as {
      tablist: FakeElement
      select: (index: number) => void
    }
    const tab = (i: number) => tablist.children[i] as FakeElement
    const selected = () => (tablist.children as FakeElement[]).findIndex(b => b.attributes['aria-selected'] === 'true')

    select(0)
    tab(0).dispatch('keydown', { key: 'End' })
    expect(selected()).toBe(3)
    tab(3).dispatch('keydown', { key: 'Home' })
    expect(selected()).toBe(0)
  })

  // The handler must not swallow keys it does not act on, or Tab could not
  // move focus out of the tablist.
  it('leaves an unrelated key alone, selection and default action both', () => {
    const { tablist, select } = renderTabs(doc, ['A', 'B', 'C']) as unknown as {
      tablist: FakeElement
      select: (index: number) => void
    }
    select(1)
    let prevented = false
    const preventDefault = () => {
      prevented = true
    }
    ;(tablist.children[1] as FakeElement).dispatch('keydown', { key: 'Tab', preventDefault })
    expect((tablist.children[1] as FakeElement).attributes['aria-selected']).toBe('true')
    expect(prevented).toBe(false)
  })

  it('shows exactly one pane at a time', () => {
    const { panes, select } = renderTabs(doc, ['A', 'B']) as unknown as {
      panes: FakeElement[]
      select: (index: number) => void
    }
    select(1)
    expect(panes.filter(p => p.style.display !== 'none')).toHaveLength(1)
    expect(panes[1]?.style.display).not.toBe('none')
  })

  it('clicking a tab selects it', () => {
    const { tablist, panes } = renderTabs(doc, ['A', 'B']) as unknown as {
      tablist: FakeElement
      panes: FakeElement[]
    }
    ;(tablist.children[1] as FakeElement).dispatch('click')
    expect((tablist.children[1] as FakeElement).attributes['aria-selected']).toBe('true')
    expect(panes[1]?.style.display).not.toBe('none')
    expect(panes[0]?.style.display).toBe('none')
  })

  // The parent iframe sizes itself from a mutation observer, and swapping a
  // pane's `display` does not fire one — renderTabs signals the caller via an
  // injected callback instead of reaching for `globalThis.homebridge`.
  it('invokes onLayoutChange after a tab switch without reading globalThis.homebridge', () => {
    const calls: number[] = []
    const globalCalls: number[] = []
    // @ts-expect-error test-only global stub to prove renderTabs ignores globals.
    globalThis.homebridge = {
      fixScrollHeight: () => globalCalls.push(1),
    }
    try {
      const { select } = renderTabs(doc, ['A', 'B'], {
        onLayoutChange: () => calls.push(1),
      }) as unknown as { select: (index: number) => void }
      const before = calls.length
      select(1)
      expect(calls.length).toBe(before + 1)
      expect(globalCalls).toEqual([])
    }
    finally {
      // @ts-expect-error see above
      delete globalThis.homebridge
    }
  })

  // U4: without id/aria-controls/aria-labelledby/role="tabpanel", a screen
  // reader has no way to tell which pane belongs to which tab button.
  it('cross-references every button and pane for assistive tech', () => {
    const { tablist, panes } = renderTabs(doc, ['A', 'B', 'C']) as unknown as {
      tablist: FakeElement
      panes: FakeElement[]
    }
    const buttons = tablist.children as FakeElement[]
    buttons.forEach((b, i) => {
      expect(b.id).toBeTruthy()
      expect(b.attributes['aria-controls']).toBe(panes[i]!.id)
    })
    panes.forEach((p, i) => {
      expect(p.attributes.role).toBe('tabpanel')
      expect(p.id).toBeTruthy()
      expect(p.attributes['aria-labelledby']).toBe(buttons[i]!.id)
    })
    // Every id is unique — a duplicate would make aria-controls/aria-labelledby
    // ambiguous.
    expect(new Set(buttons.map(b => b.id)).size).toBe(buttons.length)
    expect(new Set(panes.map(p => p.id)).size).toBe(panes.length)
  })

  // U4: a roving tabindex keeps the strip a single Tab stop — arrow keys, not
  // Tab, move between tabs, which is what a tablist's own controls are
  // supposed to do.
  it('keeps exactly one button in the Tab order at a time', () => {
    const { tablist, select } = renderTabs(doc, ['A', 'B', 'C']) as unknown as {
      tablist: FakeElement
      select: (index: number) => void
    }
    const buttons = tablist.children as FakeElement[]
    expect(buttons.map(b => b.tabIndex)).toEqual([0, -1, -1])
    select(2)
    expect(buttons.map(b => b.tabIndex)).toEqual([-1, -1, 0])
  })

  // U5: building the shell must not steal focus from wherever the host page
  // already had it — only a user actually driving the tabs should move focus.
  // Attached AFTER construction, which is the order index.html uses: the count
  // stays at zero because nothing focused, not because nothing could.
  it('does not focus a tab merely from being constructed', () => {
    const { tablist } = renderTabs(doc, ['A', 'B']) as unknown as { tablist: FakeElement }
    doc.root.append(tablist)
    const buttons = tablist.children as FakeElement[]
    expect(buttons.every(b => b.focusCount === 0)).toBe(true)
  })

  it('still focuses the tab when selection is keyboard- or click-driven', () => {
    const { tablist } = renderTabs(doc, ['A', 'B']) as unknown as { tablist: FakeElement }
    // In the document first: `focus()` on a detached node is a no-op, and the
    // fake counts nothing for one either.
    doc.root.append(tablist)
    const buttons = tablist.children as FakeElement[]
    buttons[1]!.dispatch('click')
    expect(buttons[1]!.focusCount).toBe(1)
  })

  // A pane of pure prose (Help) has nothing focusable inside it, so without a
  // tabindex of its own there is no way to reach or scroll it from the keyboard.
  it('puts every pane in the Tab order so a prose-only pane is reachable', () => {
    const { panes } = renderTabs(doc, ['A', 'B', 'C']) as unknown as { panes: FakeElement[] }
    expect(panes.map(p => p.tabIndex)).toEqual([0, 0, 0])
  })
})

describe('renderDeviceList', () => {
  it('groups devices by type', () => {
    const { list } = renderDeviceList(doc, DEVICES, () => {}) as unknown as { list: FakeElement }
    const headings = (list.children as FakeElement[]).filter(c => c.className.includes('list-group-item-secondary'))
    expect(headings.map(h => h.textContent)).toEqual(['Cameras', 'Chimes'])
  })

  it('filters by name, case-insensitively', () => {
    const { filter, rows } = renderDeviceList(doc, DEVICES, () => {}) as unknown as {
      filter: (term: string) => void
      rows: () => FakeElement[]
    }
    filter('door')
    expect(rows().filter(r => r.style.display !== 'none').map(r => r.dataset.id)).toEqual(['a'])
  })

  it('never lets a hostile device name become an element', () => {
    const hostile = [
      { ...DEVICES[0]!, name: '<img src=x onerror=alert(1)>' },
    ]
    const { list } = renderDeviceList(doc, hostile, () => {}) as unknown as { list: FakeElement }
    // Load-bearing: `textContent` only returns the raw payload if the row
    // assigned it via `.textContent =`. An `innerHTML` mutation would have
    // parsed the string into (fake) child elements and returned '' here —
    // proven by mutating renderDeviceList and watching this assertion fail
    // (see the fix-wave report's mutation table). A prior `findByTag(...,
    // 'IMG')` assertion here could never fail — FakeElement's `innerHTML`
    // setter never creates child elements — and has been removed.
    expect(list.textContent).toContain('<img src=x onerror=alert(1)>')
  })

  // Hiding the rows but keeping the heading left "CHIMES" floating over
  // nothing — the filtered list read as if it still had results in that group.
  it('hides a group heading whose rows are all filtered out, and brings it back', () => {
    const { list, filter } = renderDeviceList(doc, DEVICES, () => {}) as unknown as {
      list: FakeElement
      filter: (term: string) => void
    }
    const headings = (list.children as FakeElement[]).filter(c => c.className.includes('list-group-item-secondary'))
    const [cameras, chimes] = headings
    filter('door')
    // 'Doorbell' is a camera and 'Ding Dong' is not, so exactly one heading survives.
    expect(cameras?.style.display).not.toBe('none')
    expect(chimes?.style.display).toBe('none')
    filter('')
    expect(headings.map(h => h.style.display)).toEqual(['', ''])
  })

  it('reports the selected device id', () => {
    const seen: string[] = []
    const { rows } = renderDeviceList(doc, DEVICES, id => seen.push(id)) as unknown as { rows: () => FakeElement[] }
    rows()[1]?.dispatch('click')
    expect(seen).toEqual(['b'])
  })

  it('marks exactly one row selected, moving selection off a previously active row', () => {
    const { rows } = renderDeviceList(doc, DEVICES, () => {}) as unknown as { rows: () => FakeElement[] }
    const [first, second] = rows()
    first?.dispatch('click')
    expect(first?.className).toContain('active')
    second?.dispatch('click')
    expect(first?.className).not.toContain('active')
    expect(second?.className).toContain('active')
    expect(rows().filter(r => r.className.includes('active'))).toHaveLength(1)
  })
})

describe('renderDetail', () => {
  it('groups controls under General / Live view / Recording', () => {
    const { bodies } = renderDetail(doc, DEVICES[0]!) as unknown as { bodies: Record<string, FakeElement> }
    expect(Object.keys(bodies)).toEqual([
      'General',
      'Live view',
      'Recording',
    ])
  })

  it('never lets a hostile device name become an element in the heading', () => {
    const hostile = { ...DEVICES[0]!, name: '<img src=x onerror=alert(1)>' }
    const { heading } = renderDetail(doc, hostile) as unknown as { heading: FakeElement }
    // Load-bearing for the same reason as the device-list test above: this
    // fails against an innerHTML-based renderer. The former `findByTag(pane,
    // 'IMG')` companion assertion could never fail and has been removed.
    expect(heading.textContent).toBe('<img src=x onerror=alert(1)>')
  })

  // U3: `renderDetail` used to focus the heading before returning, while the
  // pane was still detached — a silent no-op in every real browser, so
  // selecting a device never moved focus at all. The fake counted it anyway.
  // `mount` now inserts first and focuses second, and the fake only counts a
  // focus on a node reachable from the document, so this assertion is the real
  // ordering guarantee: swap the two lines in `mount` and it goes back to 0.
  it('makes the heading a programmatic focus target and focuses it once mounted', () => {
    const container = doc.createElement('div')
    doc.root.append(container)
    const { heading, mount } = renderDetail(doc, DEVICES[0]!) as unknown as {
      heading: FakeElement
      mount: (container: FakeElement) => void
    }
    expect(heading.tabIndex).toBe(-1)
    // Nothing focused yet — building the pane must not claim focus on its own.
    expect(heading.focusCount).toBe(0)
    mount(container)
    expect(heading.focusCount).toBe(1)
  })

  // Found by driving the real UI: selecting a chime drew "Live view" and
  // "Recording" as bordered dividers with nothing under them, because
  // capability gating leaves those bodies empty. Same defect the device list
  // already fixes for its group headings.
  it('hides a section whose body has no controls, label and all', () => {
    const container = doc.createElement('div')
    doc.root.append(container)
    const { bodies, mount, pane } = renderDetail(doc, DEVICES[2]!) as unknown as {
      bodies: Record<string, FakeElement>
      pane: FakeElement
      mount: (container: FakeElement) => void
    }
    // Only General gets a control for a chime, exactly as the caller fills it.
    bodies.General!.append(doc.createElement('input'))
    mount(container)

    const labelOf = (name: string) =>
      (pane.children as FakeElement[]).find(c => c.textContent === name)
    expect(labelOf('General')!.style.display).toBe('')
    expect(bodies.General!.style.display).toBe('')
    for (const empty of ['Live view', 'Recording']) {
      expect(labelOf(empty)!.style.display, empty).toBe('none')
      expect(bodies[empty]!.style.display, empty).toBe('none')
    }
  })

  // The Recording body ALWAYS carries the tier-warning element, which hides
  // itself when there is nothing to warn about — so "has children" is not the
  // same question as "has anything to show".
  it('treats a section holding only a hidden element as empty', () => {
    const container = doc.createElement('div')
    doc.root.append(container)
    const { bodies, mount, pane } = renderDetail(doc, DEVICES[1]!) as unknown as {
      bodies: Record<string, FakeElement>
      pane: FakeElement
      mount: (container: FakeElement) => void
    }
    const hiddenWarning = doc.createElement('div')
    hiddenWarning.style.display = 'none'
    bodies.Recording!.append(hiddenWarning)
    mount(container)

    const label = (pane.children as FakeElement[]).find(c => c.textContent === 'Recording')
    expect(label!.style.display).toBe('none')

    // ...and it comes back the moment the warning has something to say.
    hiddenWarning.style.display = ''
    mount(container)
    expect(label!.style.display).toBe('')
  })

  it('replaces whatever the detail pane held before', () => {
    const container = doc.createElement('div')
    doc.root.append(container)
    container.textContent = 'Select a device from the list.'
    const { pane, mount } = renderDetail(doc, DEVICES[1]!) as unknown as {
      pane: FakeElement
      mount: (container: FakeElement) => void
    }
    mount(container)
    expect(container.children).toEqual([pane])
    expect(container.textContent).toContain('Backyard')
  })

  // A label sitting above a body is only a heading visually; without the pair
  // a screen reader reads "Recording" as a stray line and then the controls
  // with no idea they belong to it.
  it('ties each section body to its label with role=group and aria-labelledby', () => {
    const { pane, bodies } = renderDetail(doc, DEVICES[0]!) as unknown as {
      pane: FakeElement
      bodies: Record<string, FakeElement>
    }
    const labelText = new Map(
      (pane.children as FakeElement[]).filter(c => c.id).map(c => [c.id, c.textContent]),
    )
    for (const [name, body] of Object.entries(bodies)) {
      expect(body.attributes.role).toBe('group')
      // The id actually resolves to the label carrying this section's name —
      // a dangling aria-labelledby announces nothing.
      expect(labelText.get(body.attributes['aria-labelledby']!)).toBe(name)
    }
  })

  // Two panes in one document must not share label ids, or aria-labelledby
  // points at whichever one happens to be first.
  it('gives two panes disjoint section label ids', () => {
    const first = renderDetail(doc, DEVICES[0]!) as unknown as { bodies: Record<string, FakeElement> }
    const second = renderDetail(doc, DEVICES[1]!) as unknown as { bodies: Record<string, FakeElement> }
    const ids = (b: Record<string, FakeElement>) => Object.values(b).map(x => x.attributes['aria-labelledby'])
    expect(new Set([
      ...ids(first.bodies),
      ...ids(second.bodies),
    ]).size).toBe(6)
  })

  it('invokes onLayoutChange on mount without reading globalThis.homebridge', () => {
    const calls: number[] = []
    const globalCalls: number[] = []
    // @ts-expect-error test-only global stub to prove renderDetail ignores globals.
    globalThis.homebridge = {
      fixScrollHeight: () => globalCalls.push(1),
    }
    try {
      const container = doc.createElement('div')
      doc.root.append(container)
      const { mount } = renderDetail(doc, DEVICES[0]!, {
        onLayoutChange: () => calls.push(1),
      }) as unknown as { mount: (container: FakeElement) => void }
      expect(calls).toEqual([])
      mount(container)
      expect(calls).toEqual([1])
      expect(globalCalls).toEqual([])
    }
    finally {
      // @ts-expect-error see above
      delete globalThis.homebridge
    }
  })
})

describe('renderQualitySelect', () => {
  const device = { id: 'cam1' }

  it('renders every option, in order, with the current value selected', () => {
    const { wrap, select } = renderQualitySelect(doc, device, 'medium') as unknown as { wrap: FakeElement, select: FakeElement }

    expect(select.tagName).toBe('SELECT')
    const options = select.children as FakeElement[]
    expect(options.map(o => o.value)).toEqual(QUALITY_OPTIONS.map(([value]) => value))
    expect(options.filter(o => o.selected).map(o => o.value)).toEqual(['medium'])
    const caption = (wrap.children as FakeElement[]).find(c => c.tagName === 'LABEL')
    expect(caption?.attributes.for).toBe('cam1-quality')
    expect(select.id).toBe('cam1-quality')
    expect(wrap.textContent).toContain('640 × 360')
  })

  it('selects nothing when the stored value is unknown, rather than guessing', () => {
    const { select } = renderQualitySelect(doc, device, 'ultra') as unknown as { select: FakeElement }
    expect((select.children as FakeElement[]).some(o => o.selected)).toBe(false)
  })

  it('renders a console-supplied device id as an inert attribute, never as markup', () => {
    const payload = '"><img src=x onerror=alert(1)>'

    const { wrap, select } = renderQualitySelect(doc, { id: payload }, 'auto') as unknown as { wrap: FakeElement, select: FakeElement }

    const caption = (wrap.children as FakeElement[]).find(c => c.tagName === 'LABEL')
    expect(caption?.attributes.for).toBe(`${payload}-quality`)
    expect(select.id).toBe(`${payload}-quality`)
  })
})

describe('renderRecordingSelect', () => {
  const device = { id: 'cam1' }

  it('renders every recording mode with the current value selected and optional restart badge', () => {
    const { wrap, select } = renderRecordingSelect(doc, device, 'on-demand', true) as unknown as { wrap: FakeElement, select: FakeElement }

    expect(select.tagName).toBe('SELECT')
    const options = select.children as FakeElement[]
    expect(options.map(o => o.value)).toEqual(RECORDING_OPTIONS.map(([value]) => value))
    expect(options.filter(o => o.selected).map(o => o.value)).toEqual(['on-demand'])
    expect(select.id).toBe('cam1-recording')
    expect(wrap.textContent).toContain('restart required')
    expect(select.getAttribute('aria-describedby')).toBe('cam1-recording-restart')
  })
})

describe('renderToggle', () => {
  const payload = '<img src=x onerror=alert(1)>'

  it('carries the Bootstrap switch classes on both the wrapper and the input', () => {
    const { wrap, input } = renderToggle(makeDoc(), 'cam1-hksv', 'Some setting') as unknown as { wrap: FakeElement, input: FakeElement }
    expect(wrap.className.split(' ')).toEqual(expect.arrayContaining(['form-check', 'form-switch']))
    expect(input.className.split(' ')).toContain('form-check-input')
  })

  it('renders a console-supplied device name and id as inert text, never as markup', () => {
    const { wrap, input, caption } = renderToggle(makeDoc(), `${payload}-packageCamera`, `${payload} ${PACKAGE_LABEL}`) as unknown as { wrap: FakeElement, input: FakeElement, caption: FakeElement }

    expect(input.id).toBe(`${payload}-packageCamera`)
    expect(caption.attributes.for).toBe(`${payload}-packageCamera`)
    expect(wrap.textContent).toContain(payload)
    expect(wrap.outerHTML).not.toContain('<img')
  })

  it('names the control with its label alone, marker and badges outside it', () => {
    const d = makeDoc()
    const { wrap, caption, input } = renderToggle(d, 'cam1-audio', AUDIO_LABEL, true) as unknown as {
      wrap: FakeElement
      caption: FakeElement
      input: FakeElement
    }
    const { badge, reset } = renderBadge(d, true, () => {}) as unknown as { badge: FakeElement, reset: FakeElement }
    wrap.append(badge, reset)

    expect(caption.tagName).toBe('LABEL')
    expect(caption.attributes.for).toBe(input.id)
    expect(caption.textContent).toBe(AUDIO_LABEL)
    expect(wrap.textContent).toContain('restart required')
    expect(wrap.textContent).toContain('overridden')
    expect(caption.children).toHaveLength(0)
    expect(wrap.children).toContain(reset)
    expect(wrap.className.split(' ')).toEqual(expect.arrayContaining(['form-check', 'form-switch']))
    expect(input.className.split(' ')).toContain('form-check-input')
    expect(caption.className.split(' ')).toContain('form-check-label')
  })

  it('reaches the control with the restart requirement through its description', () => {
    const d = makeDoc()
    const { wrap, caption, input } = renderToggle(d, 'cam1-talkback', TALKBACK_LABEL, true) as unknown as {
      wrap: FakeElement
      caption: FakeElement
      input: FakeElement
    }

    expect(caption.textContent).toBe(TALKBACK_LABEL)

    const describedBy = (input.getAttribute('aria-describedby') ?? '').split(' ').filter(Boolean)
    expect(describedBy).not.toHaveLength(0)
    const described = describedBy.map((id) => {
      const target = (wrap.children.filter(child => child instanceof FakeElement) as FakeElement[]).find(child => child.id === id)
      if (!target)
        throw new Error(`aria-describedby points at #${id}, which is not on the control`)
      return target.textContent
    })
    expect(described).toContain('restart required')
  })

  it('describes nothing when the setting takes effect immediately', () => {
    const { input } = renderToggle(makeDoc(), 'cam1-expose', 'Some setting', false) as unknown as { input: FakeElement }
    expect(input.getAttribute('aria-describedby')).toBeNull()
  })

  it('renders a marker only when needsRestart is true', () => {
    const withRestart = renderToggle(makeDoc(), 'cam1-hksv', 'Some setting', true) as unknown as { wrap: FakeElement }
    const withoutRestart = renderToggle(makeDoc(), 'cam1-expose', 'Some setting', false) as unknown as { wrap: FakeElement }
    const defaultRestart = renderToggle(makeDoc(), 'cam1-quality', 'Some setting') as unknown as { wrap: FakeElement }
    expect(withRestart.wrap.textContent).toContain('restart')
    expect(withoutRestart.wrap.textContent).not.toContain('restart')
    expect(defaultRestart.wrap.textContent).not.toContain('restart')
  })

  it('says "restart" exactly once on the rendered audio, talkback and hksv controls', () => {
    for (const label of [AUDIO_LABEL, TALKBACK_LABEL, HKSV_LABEL]) {
      const { wrap } = renderToggle(makeDoc(), 'cam1-x', label, true) as unknown as { wrap: FakeElement }
      const occurrences = wrap.textContent.toLowerCase().split('restart').length - 1
      expect(occurrences, label).toBe(1)
    }
  })

  it('renders camera toggles including the package lens with Bootstrap switch markup', () => {
    const doorbell = {
      id: 'cam1',
      type: 'camera',
      hasMic: true,
      hasSpeaker: true,
      hasPackageCamera: true,
    }
    const d = makeDoc()
    const rendered = cameraToggles(doorbell).map(({ key, label }) => {
      const { wrap, input, caption } = renderToggle(d, `${doorbell.id}-${key}`, label, NEEDS_RESTART.has(key as 'audio')) as unknown as { wrap: FakeElement, input: FakeElement, caption: FakeElement }
      input.checked = Boolean(defaultFor(ensureConfig(null), key))
      return { key, wrap, input, caption }
    })
    const pkg = rendered.find(c => c.key === 'packageCamera')
    expect(pkg).toBeDefined()
    expect(pkg!.input.type).toBe('checkbox')
    expect(pkg!.input.id).toBe('cam1-packageCamera')
    expect(pkg!.caption.attributes.for).toBe('cam1-packageCamera')
    expect(pkg!.wrap.tagName).toBe('DIV')
    expect(pkg!.wrap.textContent).toContain(PACKAGE_LABEL)
    expect(pkg!.wrap.textContent).toContain('restart required')
    expect(pkg!.input.checked).toBe(false)
    for (const key of ['packageCamera', 'audio', 'talkback']) {
      const wrap = rendered.find(c => c.key === key)?.wrap
      expect(wrap?.className.split(' '), key).toEqual(expect.arrayContaining(['form-check', 'form-switch']))
    }
  })
})

describe('settings help copy', () => {
  it('describes Package Lens as a native second video sensor inside the single Doorbell tile', () => {
    const html = readFileSync('homebridge-ui/public/index.html', 'utf8')
    expect(html).toContain('<dt>Package Lens</dt>')
    expect(html).toContain('second video sensor')
    expect(html).toContain('Doorbell tile')
    expect(html).toContain('view-only')
    expect(html.toLowerCase()).not.toContain('second accessory')
  })
})

describe('the fake DOM moves nodes, as the real one does', () => {
  it('detaches an already-parented node on before(), not just on append()', () => {
    const oldParent = new FakeElement('div')
    const moved = new FakeElement('span')
    oldParent.append(moved)

    const newParent = new FakeElement('div')
    const anchor = new FakeElement('p')
    newParent.append(anchor)
    anchor.before(moved)

    expect(oldParent.children).toEqual([])
    expect(newParent.children).toEqual([moved, anchor])
    expect(moved.parent).toBe(newParent)
  })

  it('keeps the insertion point right when the moved node is an earlier sibling', () => {
    const parent = new FakeElement('div')
    const first = new FakeElement('span')
    const anchor = new FakeElement('p')
    parent.append(first, anchor)

    anchor.before(first)

    expect(parent.children).toEqual([first, anchor])
  })
})

describe('renderBadge', () => {
  it('renders a default badge with no reset control when inherited', () => {
    const { badge, reset } = renderBadge(doc, false, () => {}) as unknown as { badge: FakeElement, reset: FakeElement | undefined }
    expect(badge.textContent).toBe('default')
    expect(reset).toBeUndefined()
  })

  it('renders an overridden badge with a reset control when not inherited', () => {
    const { badge, reset } = renderBadge(doc, true, () => {}) as unknown as { badge: FakeElement, reset: FakeElement | undefined }
    expect(badge.textContent).toBe('overridden')
    expect(reset).toBeDefined()
    expect(reset?.tagName).toBe('BUTTON')
  })

  // Every reset button on a detail pane renders the same word. Without a
  // per-setting accessible name a screen reader user hears "reset" four times
  // over and cannot tell which setting any of them belongs to.
  it('names the setting on the reset control, so four resets are not four bare "reset"s', () => {
    const { reset } = renderBadge(doc, true, () => {}, 'HomeKit Secure Video') as unknown as { reset: FakeElement }
    expect(reset.attributes['aria-label']).toContain('HomeKit Secure Video')
    // The visible text stays short; the accessible name is the long one.
    expect(reset.textContent).toBe('reset')
    const other = renderBadge(doc, true, () => {}, 'Live view quality') as unknown as { reset: FakeElement }
    expect(other.reset.attributes['aria-label']).not.toBe(reset.attributes['aria-label'])
  })

  it('the reset control calls back when clicked', () => {
    const calls: number[] = []
    const { reset } = renderBadge(doc, true, () => calls.push(1)) as unknown as { reset: FakeElement }
    reset.dispatch('click')
    expect(calls).toEqual([1])
  })
})
