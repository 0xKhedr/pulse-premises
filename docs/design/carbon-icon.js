// <cb-icon name="checkmark-filled" size="16"> — Carbon icon (Iconify carbon set), tinted by currentColor. Renders in shadow DOM so host style resets don't affect it.
if (!customElements.get('cb-icon')) {
  customElements.define('cb-icon', class extends HTMLElement {
    static get observedAttributes() { return ['name', 'size']; }
    constructor() {
      super();
      const root = this.attachShadow({ mode: 'open' });
      root.innerHTML = '<style>:host{display:inline-flex;flex:none;vertical-align:middle;line-height:0}span{display:block;background-color:currentColor;-webkit-mask-position:center;mask-position:center;-webkit-mask-size:contain;mask-size:contain;-webkit-mask-repeat:no-repeat;mask-repeat:no-repeat}</style><span part="glyph"></span>';
      this._g = root.querySelector('span');
    }
    connectedCallback() { this.r(); }
    attributeChangedCallback() { this.r(); }
    r() {
      if (!this._g) return;
      const n = this.getAttribute('name') || 'help';
      const s = (parseInt(this.getAttribute('size'), 10) || 16) + 'px';
      const u = 'url("https://api.iconify.design/carbon/' + n + '.svg")';
      const g = this._g.style;
      g.width = s; g.height = s; g.webkitMaskImage = u; g.maskImage = u;
    }
  });
}
