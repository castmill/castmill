# RSS News widget

The system `rss-news` widget shows the stories of an RSS, Atom or JSON feed.
Data comes from the `rss` pull integration (every 10 minutes, and on demand).
The template is generated, frozen in a migration and rendered by every player,
including the Chrome 38 legacy Android player and old WebOS players.

| Piece | Location |
|---|---|
| Migration (in-place replacement) | `packages/castmill/priv/repo/migrations/20261215090000_redesign_rss_news_widget.exs` |
| Frozen template / previous row | `priv/repo/migrations/data/20261215090000_rss_news_{template,previous}.json` |
| Template generator | `packages/castmill/scripts/build-rss-news-template.cjs` (`yarn build:rss-news-template`) |
| Fetcher | `packages/castmill/lib/castmill/widgets/integrations/fetchers/rss.ex` |
| Font | `packages/castmill/priv/static/widgets/rss-news/fonts/castmill-news-serif.woff2` (+ `OFL.txt`) |
| Server tests | `test/castmill/widgets/rss_news_widget_test.exs`, `test/castmill/widgets/integrations/fetchers/rss_test.exs` |
| Player tests | `packages/player/tests/rss-news.spec.ts` (+ `fixtures/rss-news-template.json`), `text-autoscroll.spec.ts` |

## Layouts

`options.layout` picks one of five editorial layouts. All of them are laid
out in base-font `em` (`fontScale: true`, root `font-size: 1em`) and adapt to
`@shape` (portrait, square, landscape, wide, ultrawide).

- **Spotlight:** one story per page, a full-bleed photo with a slow Ken Burns
  motion under a scrim, a kicker (category, time), the headline and the
  description. Without a photo, it becomes a typographic page.
- **Front page:** a newspaper page of three stories, a lead story with a
  photo and two side stories, paged through the feed by `position`. The lead
  is the page's first story with a photo (or its first story); the others
  keep their order, and the three slots fade in one after another. Each story
  finds its page's photos through `data.items[i]`, so this costs about 75 KB
  of template JSON but needs no player feature.
- **River:** a masthead rail (clock, date, feed) and a slow vertical scroll of
  every story. On portrait and square screens the rail is a fixed-height
  header with only the feed title and the clock.
- **Poster:** one story per page, set in large type, no photos.
- **Ticker:** a horizontal crawl of headlines; a full bar on wide and
  ultrawide screens and a lower third on other shapes.

`auto` (the default, and any unknown value) shows the ticker on wide and
ultrawide screens, the poster when `show_image` is off or the feed has no
images (`imageCount == 0`), and the spotlight otherwise.

## Options

`feed_url`, `max_items` (1–100, default 10), `layout`, `theme` (`night`,
`poster` labelled "Paper", `brand`), `accent` (colour, only for the brand
theme), `motion` (`full`, `calm`, `still`), `page_duration` (3–60 s, default
12) and `show_image`. The redesign dropped the old options; saved values for
them are ignored, because `Schema.validate_data` only reads the schema's keys.

`motion: still` turns off Ken Burns and cuts between pages instead of fading.

The spotlight, front page and poster show a progress bar, one segment per
page (up to 20, 12 on the front page; hidden for longer feeds). Earlier
segments are full and the current one fills during the page, even with
`motion: still`, because it tells the time left. Animations have fixed
durations, so the fill moves over 60 s (the longest page) and is
`calc(6000% / page_duration)` wide: it is full when the page ends. Faint
segments are the ink at a lower opacity, so the bar binds its colours once.

## Making text fit

Headlines autofit within fixed boxes. Descriptions autofit down to a readable
`autoscroll.minSize`; longer ones stay at that size and glide upwards with
faded edges, ending before the page changes (`autoscroll.duration` is the
page duration). They scroll at 0.5 em/s with 0.75 em edges, faster only when
needed to finish within the page. Labels (clock, date, time, category) have fixed sizes and end
in an ellipsis. The river and ticker scroll at `emSpeed`, so they keep the same
pace on every screen size.

## Data contract

The fetcher emits `feedTitle`, `feedInitials` (one to three letters from the
feed title, for photo placeholders), `feedLanguage`, `imageCount` (the number of
cached items with an image) and `items`, each with `position` (1-based),
`title`, `description`, `image`, `categories`, `pubDate` and
`pubDateFormatted`. Right-to-left `feedLanguage`s (Arabic, Persian, Hebrew,
Urdu) mirror the layout. The front page needs `position`: payloads cached before
the fetcher emitted it show the spotlight instead, until the next fetch.

## Photos that fail

Photos are `optional` images over a placeholder: the accent colour with the
feed initials in a badge (on the spotlight, a faint accent wash, with the
badge centred on tall screens). A photo that fails to load (for example a
certificate an old Android player doesn't trust) shows the placeholder and
doesn't hold the page; the player doesn't try that URL again until it
restarts. Payloads cached before `feedInitials` show the placeholder without
the badge.

Rounded photo boxes also set `-webkit-mask-image` (`ROUND_CLIP` in the
builder): old WebKit, such as Chrome 53 on Android 5.1, doesn't clip
composited children (the moving photo) to `border-radius` otherwise.

## Old players

- Old players ignore `autoscroll` and shrink long descriptions until they fit,
  so the full text is still shown, only smaller.
- Players without `emSpeed` use `speed` (px/s), which is always set as well.
- Players without the `fade` transition cut between pages.
- Players without `paginated-list.activeOnly` render the classic list.
- The progress fill's width uses `concat` (as old as `cond`) and `calc()`,
  never `fmt`.
- The CSS avoids grid, `gap`, `var()`, `clamp()`, filters and `#rrggbbaa`,
  and only transforms and opacity are animated.
- The font is optional: players that can't load it use the system serif.
- Players without optional images keep retrying a photo that fails and hold
  the page meanwhile, as before.
- The photos' motion duration maps `page_duration` (which may be fractional)
  to whole milliseconds with nested `cond`s, rounding up, since bindings have
  no arithmetic.
- Chrome 83 WebViews (Android 11 players) paint an animated GPU layer (a Ken
  Burns photo or a scroller) over later siblings in a rotated (portrait)
  player. The overlays therefore have `transform: translateZ(0)` (`LAYER` in
  the generator), so they stay on top: the spotlight's scrim, vignette and text
  column, the river's edge fades, and the ticker's label and fades. Keep it on
  any overlay of moving content.

## Changing the template

Edit the script, run `yarn build:rss-news-template`, review the screenshots of
every layout and shape, and ship a new migration with a new frozen JSON file.
A migration must never read the script at run time. CI and reviewers can run
the script with `--check`.
