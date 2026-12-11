# Turnaround Radar v3 – PoC

Första körbara versionen av sammanslagningen: **TR-24:s 24-indikatormodell + Score Screamers universumspår**, driven av egen server (inga CORS-proxyservrar).

## Vad PoC:n innehåller

- **Universum:** 129 bolag (Sverige, Norden, USA/Europa) – ersätts med din lista på 1 145 i Beta 1
- **Tvåfas-pipeline på serversidan:** fas 1 = 1 års kurshistorik för alla bolag (tekniska indikatorer beräknas), fas 2 = fundamentaltal + analytikerdata för de 40 bästa kandidaterna
- **Komplett 24-indikatormodell** med hårdhetsreglage (sigmoid-avklingning), statusbedömning (Bekräftad vändning / Tidig vändning / Bevakning / Värdefälla)
- **Riktkursmodell med CAGR och tidshorisont** (TR-24:s fyra steg)
- **Katalysatorer (#11, 12, 15, 16, 20):** manuella flaggor i detaljvyn (i v3 ersätts de av automatiska förslag från nyhets-/insiderskanning som du bekräftar)
- Filter (sök, land, strategimall), sortering, CSV-export, "Uppdatera nu" – som utlöser skanning på servern med live-förlopp i gränssnittet

## Driftsättning på Render (ca 10 min)

1. Skapa ett GitHub-repo med **exakt dessa tre filer i roten:** `server.js`, `index.html`, `README.md`
2. Gå till https://dashboard.render.com → **New + → Web Service** → koppla repot
3. Inställningar:
   - **Runtime:** Node
   - **Build Command:** (lämna tomt)
   - **Start Command:** `node server.js`
   - **Instance Type:** Free
4. Deploya – du får adressen `https://din-app.onrender.com`
5. Öppna adressen, tryck **"Uppdatera nu"** och vänta. Första körningen tar ca 5–10 min (129 bolag med 320–380 ms paus mellan Yahoo-anrop). Förloppet syns live, och därefter fylls hela tabellen.
6. Resultatet sparas i `radar_data.json` på servern, så vid nästa besök finns tabellen direkt utan ny skanning.

## Endpoints

| Endpoint | Funktion |
|---|---|
| `GET /` | Radarns frontend |
| `GET /health` | Status (antal bolag, senaste körning) |
| `GET /api/data` | All data + pågående förlopp |
| `POST /api/refresh` | Startar ny skanning ("Uppdatera nu") |
| `GET /api/company/:ticker` | Ett bolags alla data inkl. kurshistorik |

## Nästa steg (pågående plan)

- **Beta 1:** din tickerlista på 1 145 bolag byts in i `POC_TICKERS` (server.js, rad ~30) – inget annat ändras
- **Pass 2:** bevakningslista med anteckningar/tes, "Uppdatera nu" i alla lägen, detaljgraf (EMA/Bollinger/Fibonacci/volatilitetstratt)
- **Pass 3:** Finhub-nyhetsskanner med bekräfta/avfåsta-flödet för katalysatorerna

## Felsökning

- **Ingen data efter skanning:** kontrollera `/health` och Render-loggen; Yahoo kan tillfälligt strypa – kör "Uppdatera nu" igen
- **Enstaka bolag misslyckas:** de listas under skanningen och får helt enkelt ingen rad; felaktiga tickers syns i loggen (klicka Yahoo-länken i detaljvyn för att kontrollera att tickern finns)
- **Render-instansen sover** efter ~15 min utan trafik; första anropet tar några sekunder extra
