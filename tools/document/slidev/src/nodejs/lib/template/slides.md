---
theme: default
title: __TITLE__
layout: cover
colorSchema: __COLOR_SCHEME__
aspectRatio: 16/9
canvasWidth: 1280
transition: fade
fonts:
  provider: none
  sans: DejaVu Sans
  mono: DejaVu Sans Mono
monaco: false
twoslash: false
mdc: true
mcp: false
---

<div class="deck-cover">
  <div>
    <h1>{{ $slidev.configs.title }}</h1>
    <p>What should the audience understand or be able to do by the end?</p>
  </div>
  <div class="deck-constellation" aria-hidden="true">
    <span class="link link-a"></span><span class="link link-b"></span>
    <span class="link link-c"></span><span class="link link-d"></span>
    <span class="node node-in"></span><span class="node node-upper"></span>
    <span class="node node-lower"></span><span class="node node-out"></span>
  </div>
</div>

<!-- Open with the outcome that matters to the audience. -->

---
layout: section
---

# Start with the problem

<div class="deck-section-copy">Describe the change that makes this worth discussing.</div>

---

# Follow the evidence

<p>Show how an observation leads to a decision.</p>

<div class="deck-flow" :class="{ 'is-active': $slidev.nav.currentSlideNo === 3 && !$slidev.nav.isPrintMode }" aria-hidden="true">
  <span class="deck-flow-node deck-flow-start"></span>
  <span class="deck-flow-node deck-flow-middle"></span>
  <span class="deck-flow-node deck-flow-end"></span>
  <span class="deck-flow-node deck-flow-signal"></span>
</div>

<div class="deck-steps">
  <div><h2>Understand</h2><p>Gather what is known.</p></div>
  <div><h2>Act</h2><p>Apply the evidence.</p></div>
  <div><h2>Verify</h2><p>Review the outcome.</p></div>
</div>

<!-- The route stays visible throughout the animation. -->

---
layout: two-cols
---

# Make it concrete

A grounded example can show where a decision changed or where a limitation mattered.

::right::

<div class="deck-example">
  <h2>What changed?</h2>
  <p>Use a real observation, comparison, or source that supports the conclusion.</p>
</div>

---
layout: section
---

# Leave one takeaway

<div class="deck-section-copy">State what the audience should remember or do next.</div>
