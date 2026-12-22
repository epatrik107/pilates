// Az árlista kártyáinak HTML-je, Firebase nélkül. Ugyanezt a kódot használja
// a prices.html (élő adat a böngészőben) és a tools/publish-static.mjs (a
// keresőknek szóló statikus másolat), így a kettő nem térhet el egymástól.
// Csak a format.js-t importálja: Node alatt is betölthető.
import { escapeHtml } from './format.js';

// Az árlista korlátai, egy helyen: legfeljebb ennyi tétel, és mezőnként
// legfeljebb ennyi karakter. A tools/publish-static.mjs ennél hosszabb adatot
// nem tesz ki a statikus oldalra (nem is csonkítja: hibával megáll), ezért az
// admin űrlap mezőinek maxlength értéke is innen jöjjön.
export const PRICING_LIMITS = Object.freeze({ items: 50, title: 120, price: 40, unit: 40, description: 300 });

// Ugyanaz a jelölés, mint a statikus másolaté a HTML-ben: ha az élő adat
// egyezik vele, nem cseréljük a tartalmat, így nem látszik változás.
export function priceCard(item) {
  const desc = item.description
    ? `<p class="price-desc small flex-grow-1 mb-3">${escapeHtml(item.description)}</p>`
    : '<div class="flex-grow-1"></div>';
  const unit = item.unit ? `<span class="price-desc small">/ ${escapeHtml(item.unit)}</span>` : '';
  const bar = item.highlighted ? '<div style="height:4px;background:var(--sage-500)"></div>' : '';
  return `
            <div class="col-12 col-sm-6 col-lg-4">
              <div class="card border shadow-sm h-100 overflow-hidden price-card">
                <div class="card-body p-4 d-flex flex-column">
                  <h2 class="h5 fw-semibold mb-2" style="color:var(--sage-800)">${escapeHtml(item.title)}</h2>
                  ${desc}
                  <div class="d-flex align-items-baseline gap-1 mt-auto">
                    <span class="h3 fw-bold mb-0" style="color:var(--sage-700)">${escapeHtml(item.price)}</span>
                    ${unit}
                  </div>
                </div>
                ${bar}
              </div>
            </div>`;
}

// A sorközi térközök nélküli alak: ezzel hasonlítható össze a kézzel tördelt
// statikus HTML és a sablonból jövő élő HTML.
export const squash = (html) => html.replace(/>\s+</g, '><').replace(/\s+/g, ' ').trim();

// A #pricing-container teljes tartalma a megadott tételekből.
export function renderPricingCards(items) {
  return `<div class="row g-4">${items.map((item) => priceCard(item)).join('')}</div>`;
}
