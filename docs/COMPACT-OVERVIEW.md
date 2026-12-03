# Compact overview

The Overview uses a dense layout for the four KPI totals, WAN health/speeds, selected-interface graph, CPU/memory graph, aggregate traffic graph, sales chart, station totals and gateway metrics. Gateway performance shares the bottom row with sales and station health on desktop.

Station names and location rows are available through **Station health → View** and the Stations module. Recent transactions remain a separate Overview subtab. Descriptive footnotes and duplicate labels are omitted from the compact snapshot. Alerts still display normally.

The layout is scoped to the Overview. No page-level overflow hiding or fixed zoom is used: smaller screens, larger fonts, additional WANs or visible alerts may naturally need scrolling so content remains accessible. The mobile navigation stays in one horizontal row. Graphs keep their measured Mbps values and live updates.

Browser measurements with two WANs verified all seven summary panels inside the viewport, no horizontal overflow, and no vertical page scrolling at 1440×900, 1366×768, 1280×720, 390×844 and 360×800. Navigation/permissions and interface telemetry checks passed. This change contains only frontend assets and release metadata; it can be deployed without restarting network services.
