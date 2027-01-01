# Open Analytics Design System Analysis

The design language of [Open Analytics](https://getopen.so), an open-source
analytics product. Every value in `DESIGN.md` is lifted from the shipped UI
rather than reconstructed from marketing screenshots.

**Upstream:** <https://github.com/OpenLabs-so/oa-design> (MIT)
**Product:** <https://github.com/OpenLabs-so/openanalytics> (the shipped source)

## What lives where

The upstream repository packages one design language two ways: brand tokens,
and component recipes. The harness splits them along that seam: brand-specific
tokens stay in this folder's `DESIGN.md`, while the brand-free CSS techniques
go to the `transitions-dev` pack where any design system can reach them.

| Content | Home | Why |
| --- | --- | --- |
| Palette, ink derivation, type ramp, radius scale, shadows, plates layout, spring table, copy voice, anti-patterns | `DESIGN.md` (this folder) | Brand-specific. Only useful when the brief asks for this look. |
| The squircle surface silhouette | `skills/transitions-dev/references/28-squircle-surface.md` | A CSS technique with no brand in it. Any design system can want continuous-curvature corners. |
| The measured-height dialog choreography | `skills/transitions-dev/references/29-measured-height-dialog.md` | Same. The ResizeObserver pattern is stack craft, not a brand value. |
| The label-mask tab bar | `skills/transitions-dev/references/30-label-mask-tabs.md` | Same. |

The three techniques went to `transitions-dev` because they are reusable and
the harness had no coverage for them. The other nine upstream recipes (modal,
dropdown, toast, skeleton, button, notice, floating pill, reveal, header
morph) were already covered by that pack's existing catalog, so only their
brand-specific *values* were carried here, into §4 and §6.

## Licensing

Upstream is MIT: use it, ship it, sell what you build with it. A link back is
appreciated but not required. The wordmark and logo are not part of the MIT
grant and are not reproduced here; `svg-forge` is forbidden from cloning them
under the standard mirror contract.
