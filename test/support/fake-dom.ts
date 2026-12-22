// Minimal fake DOM shared by the settings UI tests. Proves UI renderers never
// turn console-supplied text into markup (via textContent/outerHTML guards) and
// enforces real-browser focus/attachment semantics (`focus()` on a detached
// element is a no-op; `append`/`before` move already-parented nodes).

export class FakeElement {
  tagName: string
  children: (FakeElement | string)[] = []
  attributes: Record<string, string> = {}
  /** Properties, not markup — assigning these can never parse a payload. */
  id = ''
  value = ''
  selected = false
  type = ''
  checked = false
  /** Only the one CSS property ui-render.js touches. */
  style: { display: string } = { display: '' }
  /** Mirrors the real DOM's `dataset` — a property bag, never markup. */
  dataset: Record<string, string> = {}
  /**
   * `-1`, matching what a real `div` reports when it carries no `tabindex`
   * attribute — NOT `0`.
   */
  tabIndex = -1
  private listeners = new Map<string, ((event: Record<string, unknown>) => void)[]>()
  private _text = ''
  private _html?: string

  addEventListener(type: string, handler: (event: Record<string, unknown>) => void) {
    const forType = this.listeners.get(type) ?? []
    forType.push(handler)
    this.listeners.set(type, forType)
  }

  /**
   * Fires a synthetic event at every listener registered for `type`, and
   * returns what each handler returned (including async promises).
   */
  dispatch(type: string, event: Record<string, unknown> = {}): unknown[] {
    const results: unknown[] = (this.listeners.get(type) ?? []).map(handler => handler(event))
    if (type === 'input' && this.oninput)
      results.push(this.oninput())
    return results
  }

  /** Awaits every handler, so a rejecting one fails the test that fired it. */
  async fire(type: string, event: Record<string, unknown> = {}) {
    await Promise.all(this.dispatch(type, event))
  }

  parent: FakeElement | null = null
  isDocumentRoot = false

  focusCount = 0
  focus() {
    let node = this.parent
    while (node && !node.isDocumentRoot)
      node = node.parent
    if (this.isDocumentRoot || node)
      this.focusCount++
  }

  set innerHTML(value: string) {
    this._html = value
    this._text = ''
    this.children = []
  }

  get innerHTML(): string {
    return this._html ?? ''
  }

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase()
  }

  set textContent(value: string) {
    this._text = value
    this.children = []
  }

  get textContent(): string {
    if (this._html !== undefined)
      return ''
    if (this.children.length === 0)
      return this._text
    return this.children.map(c => (c instanceof FakeElement
      ? c.textContent
      : c)).join('')
  }

  set className(value: string) {
    this.attributes.class = value
  }

  get className(): string {
    return this.attributes.class ?? ''
  }

  set htmlFor(value: string) {
    this.attributes.for = value
  }

  get htmlFor(): string {
    return this.attributes.for ?? ''
  }

  setAttribute(name: string, value: string) {
    this.attributes[name] = value
  }

  getAttribute(name: string): string | null {
    return this.attributes[name] ?? null
  }

  append(...nodes: (FakeElement | string)[]) {
    for (const node of nodes) {
      if (node instanceof FakeElement)
        node.remove()
    }
    this.children.push(...nodes)
    for (const node of nodes) {
      if (node instanceof FakeElement)
        node.parent = this
    }
  }

  disabled = false
  oninput: (() => void) | null = null

  before(...nodes: (FakeElement | string)[]) {
    if (!this.parent)
      return
    for (const node of nodes) {
      if (node instanceof FakeElement)
        node.remove()
    }
    const at = this.parent.children.indexOf(this)
    this.parent.children.splice(at, 0, ...nodes)
    for (const node of nodes) {
      if (node instanceof FakeElement)
        node.parent = this.parent
    }
  }

  remove() {
    if (!this.parent)
      return
    this.parent.children.splice(this.parent.children.indexOf(this), 1)
    this.parent = null
  }

  replaceChildren(...nodes: (FakeElement | string)[]) {
    for (const node of this.children) {
      if (node instanceof FakeElement)
        node.parent = null
    }
    this.children = []
    this._text = ''
    this._html = undefined
    this.append(...nodes)
  }

  get outerHTML(): string {
    const escape = (raw: string) => raw
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
    const tag = this.tagName.toLowerCase()
    const attrs: string[] = []
    if (this.id)
      attrs.push(`id="${escape(this.id)}"`)
    if (this.type)
      attrs.push(`type="${escape(this.type)}"`)
    if (this.checked)
      attrs.push('checked')
    for (const [name, value] of Object.entries(this.attributes))
      attrs.push(`${name}="${escape(value)}"`)
    const inner = this._html ?? this.children
      .map(child => (child instanceof FakeElement
        ? child.outerHTML
        : escape(child)))
      .join('')
    return `<${tag}${attrs.length
      ? ` ${attrs.join(' ')}`
      : ''}>${inner}</${tag}>`
  }
}

export function makeDoc() {
  const root = new FakeElement('body')
  root.isDocumentRoot = true
  return {
    createElement: (tag: string) => new FakeElement(tag),
    root,
  }
}
