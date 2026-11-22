# GridShield

An offline extreme-weather power-grid resilience workbench. Open a transmission line, see where power reroutes, and trace what a second protection trip does to a hospital or relief center.

**Live demo:** [https://aariv.me/gridshield/](https://aariv.me/gridshield/)

## Run

Requires Node.js 22 or later. There are no packages to install. Run `npm start` and open `http://127.0.0.1:4178`. The browser and local server do not need internet access. For static hosting, serve `index.html`, `styles.css`, the favicon, and the application modules in `src/` from one origin. Use HTTPS for the SHA-256 export on a non-local origin. Opening `index.html` directly as a `file:` URL is not supported by standard browser module loading.

Run `nice -n 15 npm test` for the regression suite. With Chrome installed, `nice -n 15 node docs/browser-check.mjs` exercises desktop and mobile layouts, pointer and keyboard input, downloads, print pagination, and local-only requests. It refreshes the [network](docs/desktop.png) and [contingency](docs/contingency.png) screenshots. Use `CHROME_PATH` if Chrome is installed elsewhere.

## Explore

1. Select Winter Freeze Emergency, Summer Heat-Dome Peak, or Hardened Microgrid Baseline.
2. Set an hour and open or restore an asset. The network shows the **initial** solved flows, before any overload protection trips. The consequence panel shows the subsequent drops.
3. Open **N-1 cases** to evaluate each remaining in-service line and generator as the first failure. Inspect both the first-step peak and the final load lost.
4. Compare the 24-hour baseline with a battery, gas weatherization, hospital islanding, or residential demand response. Load edits set the reference MW before the hourly multiplier; manual outages affect all 24 hours until restored.
5. Download dispatch and contingency CSVs or an audit JSON. Print the separate one-page resilience brief.

The hardened preset has heavier branch ratings, more solar, and a charged grid-forming battery. Its default two-hour hospital drill opens both hospital ties. During a scheduled islanding window the opened hospital ties cannot be restored unless islanding is turned off. The freeze, heat and hardened islanding windows are 04:00 to 07:59, 17:00 to 19:59 and 18:00 to 19:59, respectively.

## What the model checks

- **DC power flow.** Construct the nodal susceptance matrix `B`, remove the island's reference row and column, solve `B * theta = P` with partial pivoting and check every nodal balance. `P_ij = b_ij * (theta_i - theta_j)`. The raw single-reference solver rejects disconnected or ill-conditioned inputs. The operational solver partitions components before solving, and a component with no grid-forming gas source or usable battery goes dark. Grid-following wind and solar do not form an island by themselves.
- **Conservation.** Generation plus battery discharge equals requested load minus shed load plus battery charge. Nodal and aggregate residuals must be strictly below `1e-9` MW. This is double-precision linear algebra, not exact rational arithmetic. A branch is overloaded if the absolute computed flow exceeds the rating; nothing is rounded before classification.
- **Dispatch and protection.** Shed tier 3 before tier 2, and tier 2 before tier 1, within each island. Within a partly served tier, share proportionally. Use available renewable output first, then gas generators in published preset order. Trip the most overloaded branch per stage and re-solve; ties use input branch order. Rewind storage to the same hourly starting state at each stage and commit only the final dispatch.
- **Contingencies.** Trip one in-service asset at a time from the selected operating point. Rank by final critical shedding, final total shedding, first-step thermal loading and asset ID; numerical failures are surfaced first. Highest initial thermal loading is reported separately from the most consequential outage. An already open line is not an N-1 candidate.
- **Storage.** Each step is one hour. `SOC_next = SOC + 0.92 * charge - discharge / 0.92`. A battery starts at 80%, retains 10%, and charges from surplus renewable output within its island. Nameplate power and energy independently cap dispatch. Storage policy is deterministic and not optimized for future demand or line constraints.
- **Comparison.** The baseline uses the preset investments and exactly the same user-entered load and outage edits. Unserved MWh sums the *settled* shedding across the day. Critical uptime is the fraction of hours with critical demand in which all critical demand was met within the solver tolerance. Critical energy served is a separate measure. The thermal drop compares the worst first-step N-1 loading at the *selected* hour as a percentage-point difference, not a relative percent. Improvements can trade off against one another.
- **Audit.** The JSON bundle hashes the UTF-8 bytes of its `payload` using SHA-256. Object keys are sorted by UTF-16 code units, arrays retain order, and values follow ECMA-262 JSON serialization semantics. This is a reproducibility checksum, not a signature or an attestation; it makes no RFC 8785 interoperability claim. CSV text fields are quoted and formula-leading text is prefixed with an apostrophe.

## Model boundaries

All maps, loads, weather and outage windows are synthetic. The workbench is inspired by the consequences of severe weather, not fitted to Winter Storm Uri or any utility telemetry. There are no AC voltage magnitudes, reactive power, losses, dynamic stability, verified black-start timing, thermal inertia, unit commitment, or field protection settings. Its trip ordering and same-hour cascade are illustrative. Do not use this workbench for real switching, emergency planning or reliability compliance.
