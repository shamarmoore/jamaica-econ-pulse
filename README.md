# Jamaica Economic Pulse

An Android app that scrapes Jamaica's economic indicators straight from the publishers, on your phone, and explains how each internal and external signal could affect the economy. It has no backend server and no AI dependency. Every number comes live from the sources below.

## What it pulls

| Source | What | Refresh |
|---|---|---|
| Bank of Jamaica (homepage + FX feed) | 12-month inflation, policy rate and next decision date, official USD/CAD/GBP/EUR rates | 6 h |
| STATIN (homepage) | CPI (monthly, YTD, point-to-point), unemployment, youth unemployment, LU4, participation, GDP growth, PPI, exports/imports | 12 h |
| IMF DataMapper API | Growth, inflation, unemployment, debt, current account, fiscal balance for Jamaica (plus US/Canada/UK growth), history and projections | 3 days |
| World Bank API | Structural exposure: remittances % GDP, tourism % exports, reserves in months of imports, fuel and food shares of imports, FDI, debt | 7 days |
| BOJ interest-rate tables (Excel) | Average commercial-bank loan rates (instalment/vehicle, personal, mortgage, overall), deposit rates, T-bill yields | 24 h |
| BOJ Remittance Bulletin (PDF) | Monthly net remittances, year-on-year change, US share | 24 h |
| Tourism Analytics (JTB & airport data) | Stopover arrivals and Montego Bay / Kingston airport passengers, year-on-year | 24 h |
| Jamaica Stock Exchange | Daily Main, Junior, Combined, Select and USD index closes (the app builds its own trend history) | 6 h |
| Jamaica MLS, JamaicaRepo & Gleaner Classifieds | Houses and land for sale (KSA, St. Thomas, St. Catherine) | 12 h |
| Jamaica Constabulary Force (stats page) | Murders, shootings, robberies and break-ins by police division, this year and the same weeks last year, shown in each house listing as rates per 100,000 beside the Jamaica rate | 24 h |
| Google News search | Crime reports from Jamaican outlets in the last 12 months that name a listing's community | when a listing opens |
| CaribbeanJobs | Openings with “analyst” in the title | 8 h |
| OpenStreetMap Nominatim + OSRM | Map points for streets and places missing from the app's checked list, and drive times from National Bakery or your work address (cached on the phone) | on demand |
| Petrojam | Weekly ex-refinery prices for gasolene 87/90, diesel, ULSD, LPG | 12 h |
| FRED (St. Louis Fed) | Brent, Henry Hub gas, Fed funds, US 10-yr, US unemployment, US CPI, consumer sentiment, broad USD, IMF food index, wheat, maize, aluminium, deep-sea freight, VIX, EM high-yield spread, Canada unemployment | 12 h |
| open.er-api.com + fawazahmed0 currency-api | USD/JMD and JPY/JMD now and 1, 3, 6 and 12 months ago | 6 h |
| NOAA National Hurricane Center | Active Atlantic storms, mentions of Jamaica, 7-day formation odds | 1 h |
| Gleaner & Observer RSS | Business headlines, auto-tagged by economic theme | 2 h |

## Decide tab
Glanceable verdicts for personal decisions, each with its reasons shown:
- **Spend** — trim / careful / normal, from inflation, real savings rates, growth, fuel & food trends, jobs and remittances.
- **Borrow** — loan-rate outlook, live loan/deposit/T-bill rates, car-loan calculator, car import-cost signals.
- **Home** — buy-now reading from average bank mortgage rates, rate outlook, inflation, building-cost pressure and income security, plus an affordability calculator. (Jamaica has no public house-price index, so prices themselves are not tracked.)
- **Invest** — example asset-class mixes for Conservative / Balanced / Growth, tilted by real JMD yields, JMD pressure, rate outlook, global risk mood and inflation; compares JMD/USD safe yields.
- **Work** — whether it’s a good time to look or negotiate, with sector temperatures from tourism, mining, remittance and news data.
- **Home → Your buying power** — compares Bank only vs NHT (you) + bank vs NHT + co-applicant + bank for any price: NHT loan (rate from average weekly income band, term from the youngest applicant’s age, July 2025 loan limits), bank top-up at the live BOJ mortgage average, deposit, closing costs, monthly payment, total interest and the maximum price you can afford. All limits and rates are editable.
- **Listings** — houses and land for sale scraped from Jamaica MLS, JamaicaRepo and Gleaner Classifieds. Homes marked under offer, under contract, pending or sold are left out, so every listing is still open to an offer. Each ad is placed on a checked OpenStreetMap point for its community, its postal zone or the street it names, and timed by car (OSRM) from National Bakery or your work address. The list is filtered to your commute window, starred for St. Thomas / Bull Bay, and sorted by best match (what you can afford) or by price. Tap ♡ to save an ad; it stays under **Saved** after the ad comes down. Each listing opens Google Maps directions to work and shows the police crime figures for its parish, plus recent Jamaican news reports of crime that name its community. Each ad says how long ago it was posted; Jamaica MLS and JamaicaRepo don't date their ads, so those show when the app first saw them instead. An ad you have opened shows ✓ Viewed and when.
- **Car** — recently posted right-hand-drive Honda Civics and Toyota GT86s (AutoAdsJa, Gleaner Classifieds, JaCars snapshot) with the monthly payment for each. Sort by newest or by price, and tap ♡ to save one. Each ad shows how long ago it was posted (AutoAdsJa gives no date, so its ads show when the app first saw them) and ✓ Viewed once you have opened it.
- **Jobs** — openings with “analyst” in the title from CaribbeanJobs (Jamaica only by default).
These are general rule-based readings, not personalised financial advice.

## Borrow section
A loan-rates outlook for the next 3–6 months (inflation vs target, real policy rate, T-bill trend, vehicle-loan rate trend, JMD, oil, US Fed), current loan/deposit/T-bill rates, what saving earns after inflation, a car-loan calculator (payment, total interest, rate sensitivity, fuel cost) and car import-cost signals (yen, US dollar, freight, pump prices).

## How the readings work
`www/js/analysis.js` holds about 25 transparent rules plus the borrowing outlook. Each one takes a live number, decides whether it signals **pressure**, **watch**, **relief** or **steady**, and states the transmission channel into Jamaica (for example: oil → import bill → current account → JMD → electricity and transport costs → CPI). The signals add up into four gauges: inflation pressure, growth momentum, external pressure and shock risk. To change a threshold, edit that file and push.

## Stock picks: Edge and Edge v2
The Trade section ranks JSE stocks two ways. Both are made nightly by `.github/workflows/forecast.yml` and saved in `data/forecasts.json`.

- **Edge** (`scripts/factor_study.py`) adds up the signals that ranked stocks well in the first half of the price history, with equal weights.
- **Edge v2** (`scripts/edge_v2.py`) runs next to Edge and does not replace it. It groups signals into themes, refits their signs and weights every quarter from data whose outcome was already known, measures pullbacks on the bid/ask midpoint, adds the Timestral forecast and company announcements, and ranks by expected 3-month excess return minus the stock's quoted spread and fees.

Both are back-tested with realistic fills: buy at the closing ask, sell at the closing bid, 0.5% fees each way, dividends included. `data/edge_v2.json` holds the v2 model, the v1 vs v2 comparison and one back-test per upgrade switched off. Each night's top 10 is logged (`data/picks_log.json`, `data/picks_log_v2.json`) and scored as it plays out.

`scripts/test_registry.py` keeps every test ever run in `data/test_registry.json` and judges each by a stricter bar: overlap-adjusted |t| of at least 3, the same sign in both halves, and at least 30 cases.

## Run it on your PC
`npm run desktop` opens the app in a Microsoft Edge app window on Windows. A small local server fetches every source for the window, so the sources that block browsers load the same as on the phone. The window keeps its data in your own Edge profile, so clearing site data in Edge also clears what you saved in the PC app. Close the window to stop the app. Use Node.js 24.5 or later, which has the certificate fix that Gleaner Classifieds needs.

To add a **JA Econ Pulse** shortcut to the desktop and the Start menu, run `npm run desktop:install`. It copies the app to `%LOCALAPPDATA%\JA Econ Pulse\app`, so the shortcut keeps working when you switch branches. Run it again after you pull changes.

### Link your phone to your PC
The link keeps your saved houses and cars, the ads you have viewed, holdings, filters, settings, and keys the same in both apps. Each app still downloads its own data. The phone and the PC must be on the same Wi-Fi.

1. On the PC, open **Sources** and turn on **Let my phone connect**. The PC shows its address and a link code.
2. If Windows asks whether Node.js may use the network, allow it on private networks.
3. On the phone, open **Sources**, go to **Desktop link**, and enter the address and the code.
4. Tap **Link to my PC**.

If the phone can't reach the PC, check that Windows lists your Wi-Fi as a private network in **Settings** > **Network & internet** > **Wi-Fi**.

While **Let my phone connect** is off, nothing on the PC listens for the phone. The phone keeps your changes and sends them when the switch is back on. To pause syncing on the phone without unlinking it, turn off **Sync with my PC**. To unlink every phone, click **New code** on the PC. Each phone links again when you enter the new code on it.

The link uses plain HTTP on port 47319, and only while the switch is on. The apps encrypt everything they send with a key made from the link code. The app window uses port 47318, which only this PC can reach.

## Building
Every push to `main` runs `.github/workflows/build.yml`:
1. **Check data sources** runs every scraper against the live sites and posts a pass/fail table in the run summary. It also runs every Monday, so if a site changes its layout you'll see a red row.
2. **Build signed APK** produces `JA-Econ-Pulse-1.0.N.apk` and attaches it to a GitHub Release.

By default the APK is signed with the fixed debug key in `android/app/debug.keystore`. That key isn't secret, but because every build uses it, new APKs install over old ones and your cached data is kept. If you later add the repo secrets `KEYSTORE_B64`, `KEYSTORE_PASSWORD`, `KEY_ALIAS` and `KEY_PASSWORD`, the build switches to a signed release build. You'd have to uninstall once when you switch.

`npm test` runs the offline tests in `tests/js` (listing parsing and placement, crime figures, directions, price sorting). **Check data sources** runs them before the live scrape.

Local preview: `cd www && python3 -m http.server`, then open it in a browser. Some sources block browser requests (CORS), so they will only load inside the app.
