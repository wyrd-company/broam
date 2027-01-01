# Brand

The Broam logo is a gem in a ring of seven segments, one for each day of a provider's week. Five are solid and two are open: a week's budget, partly used.

## Files

| File | Use |
|---|---|
| `broam-logo.svg` | The master, for light backgrounds: an ink gem and a gold ring on a transparent background. |
| `broam-logo-dark.svg` | The same drawing in one lighter gold, for dark backgrounds. |
| `broam-icon.svg` | The small mark, for 32 pixels and below, and the favicon. It changes to the dark colours when the reader's system is dark. |
| `broam-social.svg` | The master of the social images: the dark logo, the name and what Broam does, on night. |
| `broam-social.png` | The repository's social preview, 1280x640. Upload it in the repository's settings after it changes. |
| `build.sh` | Regenerates from it `broam-social.png` and `docs/user/assets/social.png` (1200x630, the social image of the published docs), then runs `published-copies.sh write`. Needs `agent-svgtools` and ImageMagick. |
| `published-copies.sh` | Lists the published logo, dark logo and favicon in `docs/user/assets` with their sources. `write` copies them from their sources. `check` fails when a copy differs from its source, and `task lint` runs it. |

The two logos and the social image share their geometry. Change them together, then run `build.sh`.

## Colours

| Name | Hex | Where | Contrast |
|---|---|---|---|
| Ink | `#1c2233` | The gem on light backgrounds | 15.8:1 on white |
| Deep gold | `#b87d00` | The ring on light backgrounds | 3.5:1 on white |
| Gold | `#f6c556` | The whole logo on dark backgrounds | 11.9:1 on night |
| Night | `#0b0e1a` | The background of the social images | |
| Paper | `#f4f5f7` | The name on night | 17.6:1 on night |
| Mist | `#b9bfd0` | The line below the name | 10.5:1 on night |

Gold on white has a contrast of only 1.6:1, so light backgrounds have their own version. In a single colour, give all three shapes the same one.

## Construction

The logo is on a 512-unit square, centred at 256,256. Angles run clockwise from the top.

- **Ring:** outer radius 236 and inner radius 198, in seven segments of 45.93° with 5.5° between them. The first starts 2.75° past the top, so the ring is symmetrical about its vertical axis. The solid segments are arcs with a stroke of 38. The open ones are outlines with a stroke of 11, drawn inside the same outer edge.
- **Gem:** a closed outline of six points and six facets, with a stroke of 11 and round joins. Every facet line ends on a corner that another line shares.

The small mark is on a 24-unit square. It keeps the seven segments, with 13° between them, and draws the open ones as a stroke of 1.25 beside the solid ones' 2.5. The gem is only its outline, solid and with sharper points, because its facet lines blur at that size.

T3 Code draws its icons in one colour with lines 2 wide, at 16 pixels, so the Kiroshi plugin has a simpler mark for the sidebar and the thread list, `BROAM_ICON` in `packages/kiroshi-plugin-broam/src/frontend/constants.mjs`. All seven segments are alike there, with a stroke of 2 and 20° between them, and the gem has four points. A thinner or fainter segment is lost at that size.

Kiroshi's lists show the plugin with an icon in colours, `kiroshi.icon` in `packages/kiroshi-plugin-broam/package.json`: the small mark in gold on a square of night with rounded corners, so that it can be seen on any theme.

The social image says the `tagline` of `docs/user/docs.yml`, so that a shared link tells what Broam is. Its type is Inter, bold at 124 units and regular at 38, converted to outlines so that rendering needs no installed font. When the tagline changes, convert the new one the same way.
