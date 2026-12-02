# Innovative Air: Water Heater Replacement Landing Page (developer handoff)

Approved design: **Option 2**, Dec 1, 2026. Paid-media landing page (Google Ads), not part of site navigation.

## What's in this package

| Path | What it is |
|---|---|
| `page/index.html` | The final page. One file: HTML, CSS and JS inline. Open it straight from the folder. |
| `page/assets/` | Every image the page uses (8 files). All paths in `index.html` are relative (`assets/...`). |
| `reference/screenshots/` | Desktop (1440 px) and mobile (iPhone 13) full-page screenshots, plus the mobile first screen. |
| `reference/sheets/` | Copy sheet (all page copy by section, with notes; "Option 2 changes" tab) and keyword coverage sheet. |
| `snippets/heat-pump-badge.html` | Ready-to-apply badge markup + CSS. **Not approved yet, do not apply.** Previews next to it. |

The page is the source of truth for layout and copy. If the copy sheet and the page ever disagree, follow the page and flag it.

## Build notes

- `<meta name="robots" content="noindex, nofollow">` stays. The page is for paid traffic only. No SEO work needed.
- Fonts: Source Sans 3 from Google Fonts (stand-in for the brand font Hypatia Sans Pro; swap if the site has a licence for it).
- Brand colours are CSS variables at the top of the `<style>` block (navy #1b365d, orange #dc6b2f, sky #4698cb, red #af272f, gold #f1b434).
- Responsive breakpoints: 1080, 900 and 600 px. The phone layout (600 px and below) is deliberate: the hero intro paragraph is hidden, the rebate card and Call / Get your free quote buttons sit right under the H1, type cards and reviews become swipe rows, and a sticky Call now / Free quote bar sits at the bottom.
- **No outbound links.** The page has no links that leave it (no financing partner links, no Google reviews/profile link, no link to the main site). The only links are `tel:` links and in-page anchors (`#estimate`, `#rebate`). Please keep it that way: conversions must happen on this page where they can be tracked.
- Only two conversion paths: phone call and the quote form. There's no online booking.

## CONFIG (one place to edit)

At the bottom of `index.html`:

```js
var CONFIG = {
  phoneDigits:  "9147937700",        // swap when the tracking number is ready
  phoneDisplay: "(914) 793-7700",
  rebateAmount: "$1,300",            // Con Edison heat pump water heater instant rebate
  rebateDeadline: "December 31, 2026" // purchase-by date in the rebate fine print
};
```

- **Phone:** (914) 793-7700 is a placeholder until the call tracking number is set up. Every phone link and every displayed number on the page is rewritten from CONFIG (`.js-phone`, `.js-phone-btn`, `.js-phone-text`). If CallRail dynamic number insertion is used instead, make sure it targets the same number.
- **Rebate:** every rebate amount on the page (hero card, rebate panel, rebate copy, FAQ) comes from `rebateAmount` via `.js-rebate-amt`. The purchase-by date comes from `rebateDeadline` via `.js-rebate-deadline`.
- The amounts are also written as static text in the HTML, so the page reads correctly even before JS runs. CONFIG wins at runtime. If you move this into a CMS, keep one source for each value.

### Rebate terms and the January update

- Con Edison instant rebate on a new qualifying heat pump water heater: **$1,300 as of Dec 1, 2026**.
- Fine print on the page (rebate section): *Con Edison electric customers only. One rebate per account per year. Purchase by December 31, 2026.*
- **January 2027:** the client will confirm the new amount and terms. Update `rebateAmount` and `rebateDeadline` in CONFIG. If the terms themselves change, also edit the fine print line (`<p class="rebate-fine">` in the rebate section).

## Quote form (front end only: needs integration)

The form validates in the browser and then calls `submitLead(data)`, which currently just logs to the console and shows the thank-you message. **Replace the body of `submitLead()` with the real hand-off** (POST to the client's form handler, CRM or webhook). It must return a Promise. On rejection, the page shows an error asking the visitor to call.

Visible fields:

| name | Label | Required |
|---|---|---|
| `name` | Name (single field) | Yes |
| `phone` | Phone (10+ digits) | Yes |
| `zip` | Zip code (5 digits) | Yes |
| `email` | Email | Yes |
| `message` | Message | No |

Hidden fields:

| name | How it's filled |
|---|---|
| `heater_type` | Set when a visitor clicks a "Get a quote for..." link on a type card: `gas_tank`, `electric_tank`, `tankless`, `heat_pump`, `indirect`. Empty if they came through any other button. |
| `gclid`, `gbraid`, `wbraid` | Google Ads click IDs, read from the page URL |
| `fbclid`, `msclkid` | Meta and Microsoft click IDs, from the URL |
| `utm_source`, `utm_medium`, `utm_campaign`, `utm_term`, `utm_content` | From the URL |
| `landing_page` | Fixed: `water-heater-replacement` |
| `website` | Spam honeypot. Hidden from people. If it's filled, the submission is dropped silently. Not sent. |

Notes:
- Click IDs and UTMs are read from the URL of this page load only. If the live setup lets visitors move between pages before converting, persist them (cookie or localStorage) and fill them from there.
- SMS opt-in and disclaimers from the main site form are left out on purpose.
- Please fire the conversion events (form submit, `tel:` clicks) your tracking setup needs. None are wired in this file.

## Open items (waiting on the client)

1. **Call tracking number:** swap into `CONFIG.phoneDigits` / `phoneDisplay` when ready.
2. **Permits and crews claims:** the page says "We handle permits where required" and "Our own crews". These are softened on purpose until the client confirms. Don't strengthen them (for example, "never subcontracted" or "we file permits for every job") unless we send updated copy.
3. **Heat pump card badge:** "$1,300 rebate" badge on the Hybrid heat pump card. **Not approved yet, so it's left out of `index.html`.** If it's approved, apply `snippets/heat-pump-badge.html` (2 steps: card markup + one mobile CSS line). Previews are in `snippets/`.
4. **Form integration:** see above (`submitLead()`).
5. **January rebate update:** see "Rebate terms" above.
# innovative-air-landing-pages
