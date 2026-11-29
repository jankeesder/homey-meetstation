# Meetstation (nl.meetstation)

Homey-app (SDK 3) die de ESPHome-meetstations via MQTT als apparaat in Homey zet.

## Installeren

```bash
cd ~/homey-apps/nl.meetstation
npm install
homey select            # kies "Thuis" (staat al goed)
homey app install
```

- `npm test` draait de unit-tests van `lib/` en, sinds 1.3.4, ook van `app.js`, `driver.js` en `device.js` op een nep-Homey (`test/helpers/fake-homey.js`) met een nepklok. Daarmee is onder andere getest dat een station na een ronde met "Normaal (5 min)" beschikbaar blijft.
- `npm run test:outage` (ongeveer 1,5 minuut) draait `test/outage.js`: de app met de echte mqtt.js-client en een gesimuleerd station op een kleine lokale test-broker (`test/helpers/broker.js`). Het zet een ongeldige poort, legt de broker 1 minuut stil en daarna nog even kort, en controleert de wachttijden, het log en de beschikbaarheid. Je eigen broker wordt niet aangeraakt.

## Instellingen

Homey → Instellingen → Apps → Meetstation → Configureren:

| Veld | Standaard |
|---|---|
| Broker-adres | geen (sinds 1.3.4), bijv. `10.0.4.99` |
| Poort | 1883 |
| Gebruikersnaam / wachtwoord | uit de app MQTT Server |

Na **Opslaan** maakt de app opnieuw verbinding. Onder **Status** zie je of hij verbonden is, welke stations hij ziet, en anders waarom niet.

- **Geen ingebouwd adres meer (sinds 1.3.4).** Een nieuwe installatie verbindt pas als er een broker-adres is ingevuld; koppelen meldt dat ook. Een installatie die al een oudere versie draaide, houdt het adres waarmee hij verbond, ook als dat alleen het vroegere ingebouwde `10.0.4.99` was: 1.3.4 slaat het bij de eerste start op als instelling (`settingsVersion` 2).
- **Controle:** de poort moet een heel getal van 1 tot en met 65535 zijn. `mqtt://` voor het adres en `adres:poort` mogen; de app haalt ze zelf uit elkaar.

## Een station toevoegen

1. Het station moet minstens één keer iets op `<naam>/modus` of `<naam>/sensor/…/state` hebben gestuurd. Die berichten zijn retained, dus dat is meestal al zo.
2. Homey → Apparaten → **+** → Meetstation → Meetstation.
3. Kies een of meer stations uit de lijst. Elk station wordt één apparaat (`data: { naam }`).
4. Het apparaat krijgt alleen de waarden van de topics die het station stuurt (zie hieronder). Een instelling "soort station" (mini of v1.2) is er niet: de app leert het uit de topics.

## Wat het apparaat doet

### Alleen de sensoren die er zijn

Een station stuurt alleen topics van de sensoren die het heeft. Het apparaat krijgt alleen die waarden, in deze volgorde:

| Topic | Waarde in Homey |
|---|---|
| `<naam>/sensor/temperatuur/state` | Temperatuur (`measure_temperature`) |
| `<naam>/sensor/temperatuur_hygrometer/state` | Temperatuur hygrometer (`measure_temperature.hygrometer`, SHT31) |
| `<naam>/sensor/luchtvochtigheid/state` | Luchtvochtigheid (`measure_humidity`) |
| `<naam>/sensor/dauwpunt/state` | Dauwpunt (`measure_temperature.dauwpunt`) |
| `<naam>/sensor/luchtdruk_zeeniveau/state` | Luchtdruk (zeeniveau) (`measure_pressure`, hoofdwaarde) |
| `<naam>/sensor/luchtdruk/state` | Luchtdruk (station) (`measure_pressure.station`) |
| `<naam>/sensor/lichtsterkte/state` | Lichtsterkte (`measure_luminance`, alleen met GY-30) |
| `<naam>/sensor/accuspanning/state` | Accuspanning (`measure_voltage`) en Accu in % (`measure_battery`, zie hieronder) |
| `<naam>/sensor/paneelspanning/state` | Paneelspanning (`measure_voltage.paneel`, v1.2) |
| `<naam>/binary_sensor/laden/state` | Laden (`meetstation_laden`, `ON`/`OFF`, v1.2) |
| `<naam>/sensor/wifi-signaal/state` | WiFi-signaal (`measure_signal_strength`) |
| `<naam>/modus` | Update modus |

**OTA aan/uit** krijgt elk station, ook als het geen `modus` stuurt (zoals meetstation-1): elk station luistert naar `<naam>/ota_mode`. Zonder modus kan de app niet zien of OTA echt actief is, en geldt voor de beschikbaarheid een interval van 15 minuten.

Daarna komen de afgeleide waarden, alleen als hun invoer er is:

- **Voorspelling en Drukverandering 3 uur:** met luchtdruk (zeeniveau).
- **Kans op mist en Kans op gladheid:** met temperatuur, luchtvochtigheid en dauwpunt.
- **Max./Min. vandaag, Max./Min. gisteren, Soort dag en Hittegolf** (sinds 1.4.0): met temperatuur.
- **Kans op nachtvorst** (sinds 1.4.0): met temperatuur en dauwpunt; de luchtdruk telt mee als die er is.

Alle waarden hebben Insights, behalve Max. en Min. vandaag (die lopen op en beginnen elke nacht opnieuw; de waarden van gisteren geven de grafiek per dag).

### Sensoren erbij en eraf

- **Erbij:** komt er een topic binnen waarvoor het apparaat nog geen waarde heeft (bijv. later een lichtsensor aangesloten), dan voegt de app die toe. Ook als het eerste bericht `nan` is: de sensor is er dan wel, alleen zonder geldige meting. Een nieuwe waarde komt onderaan het apparaat te staan.
- **Eraf:** de app haalt nooit vanzelf iets weg. Met een waarde verdwijnt ook de Insights-geschiedenis, en een sensor kan even wegvallen. `nan` (sensor faalt) wordt genegeerd.
- **Sensoren opnieuw zoeken:** Homey → het apparaat → instellingen (tandwiel) → **Herstellen**. Het scherm laat eerst zien wat er gebeurt; pas na **Uitvoeren** verandert er iets.
  - Het haalt waarden weg waarvan al 24 uur geen bericht kwam terwijl het station wel meet, met de afgeleide waarden die daarop leunen. Een station dat een dag uit staat, verliest dus niets. Update modus wordt nooit weggehaald.
  - Het wist ook het retained bericht van die sensoren op de broker (zie hieronder). Zonder MQTT-verbinding meldt het welke topics niet gewist zijn.
  - Optioneel (vinkje) zet het de waarden weer in de vaste volgorde. Homey kan een waarde alleen onderaan toevoegen. Daarom maakt de app alles vanaf de eerste verkeerde plek opnieuw aan. De huidige waarde blijft staan, maar **de Insights-geschiedenis van die waarden gaat verloren**. Het scherm toont welke waarden dat zijn.
  - Flows die een weggehaalde of opnieuw aangemaakte waarde gebruiken (bijv. "Temperatuur is veranderd"), kunnen daarna kapot zijn. Kijk ze na.

### Opgeruimde sensoren op de broker

Een retained bericht van een sensor die er niet meer is, blijft op de broker staan. Bij elke herstart van de app zou het de waarde terugbrengen. **Sensoren opnieuw zoeken** wist dat bericht zelf. Met de hand gaat het zo: publiceer een leeg retained bericht op dat topic.

- In Homey met de MQTT Client-app: Flowkaart "Publiceer bericht" met het topic, een leeg bericht en *retain* aan.
- Of vanaf een computer:

  ```bash
  mosquitto_pub -h 10.0.4.99 -u meetstation -P '<wachtwoord>' -r -n -t meetstation-1/sensor/lichtsterkte/state
  ```

Doe dat vóór Sensoren opnieuw zoeken, of laat het herstellen het doen.

### Overige

- **Dauwpunt:** komt van het station (`<naam>/sensor/dauwpunt/state`). De app rekent het niet meer zelf uit.
- **Accu (%):** zie "Accupercentage" hieronder.
- **Beschikbaarheid:** komt er 3 × de meetinterval niets binnen, maar **minstens 15 minuten**, dan wordt het apparaat "niet beschikbaar" ("Geen gegevens sinds …", of sinds 1.3.4 "Geen verbinding met de MQTT-broker (laatste gegevens …)" als de app de broker niet bereikt). De interval komt uit de laatst bekende Update modus (`Normaal (5 min)`, `Accu vol (1 min)`, `Accu laag (15 min)`; onbekend of `OTA (30 s)` = 15 min). Zie "Beschikbaarheid (sinds 1.3.3)" hieronder.
- **OTA aan/uit** (schakelaar, of de Flowkaart "Zet OTA aan/uit") publiceert `ON`/`OFF` retained met QoS 1 op `<naam>/ota_mode`. Bevestigt de broker dat niet binnen 10 s, dan meldt de schakelaar of de Flow een fout (sinds 1.3.4). Het station leest dat bij de volgende ronde. Daarna meldt de Update modus `OTA (30 s)` en is het station bereikbaar op `<naam>.local`.
- **Oudere apparaten:** een apparaat dat met een oudere versie is toegevoegd, houdt zijn waarden. Ontbrekende waarden komen erbij zodra hun topic binnenkomt. Je hoeft het niet opnieuw toe te voegen.

## Luchtdruk in hPa (sinds 1.4.2)

De luchtdruk (zeeniveau en station) staat in **hPa**, de eenheid van het KNMI en de WMO. De stations sturen al hPa; Homey toonde bij `measure_pressure` standaard "mbar". Omdat 1 mbar = 1 hPa, verandert alleen de eenheid: niets wordt omgerekend, en de capability-ID's blijven gelijk, dus de Insights-grafiek loopt door.

- Nieuwe apparaten krijgen `units: hPa` uit het driver-manifest.
- Bestaande apparaten krijgen het bij de start van de app (`setCapabilityOptions`), alleen voor de druk-capabilities die ze hebben en alleen als de eenheid nog geen hPa is. `setCapabilityOptions` vervangt alle opties van een capability; de app leest daarom eerst de huidige opties en schrijft ze samen met `units` terug, zodat bijvoorbeeld de titel "Luchtdruk (station)" blijft. In het log: `Options of measure_pressure updated: units`.
- Drukverandering 3 uur stond al in hPa/3 uur.

## Vangnet tegen te veel berichten (sinds 1.3.2)

**Wat er op 27 november 2026 misging.** meetstation-1 kreeg een zonnepaneel. Bij weinig licht (±300 lx, paneel ±4,4 V, accu ±4,1 V) zit de laadchip op de grens. De Laden-ingang (CHRG) klappert dan tussen aan en uit. ESPHome publiceert elke wissel, ongefilterd en retained. Zo kwamen er ongeveer 1000 berichten per seconde op `meetstation-1/binary_sensor/laden/state`. Dat is gemeten op de broker, met de app uitgeschakeld: 55 724 × `ON` en 55 723 × `OFF` in ongeveer een minuut.

App 1.3.0 deed voor elk bericht twee aanroepen naar Homey: de waarde zetten en "laatst gezien" opslaan. Die stonden in een wachtrij die nooit leeg raakte. Het geheugen liep vol (`FatalProcessOutOfMemory`), de app crashte en herstartte, en ook de MQTT-server-app en de rest van Homey werden traag. Er was geen MQTT-echo: de app publiceert `ota_mode` alleen als jij of een Flow de OTA-schakelaar omzet, nooit als reactie op een binnenkomend bericht.

**Wat de app nu doet:**

- **Hooguit 50 berichten per minuut per station.** Stuurt een station er meer, dan logt de app één waarschuwing. De rest van die minuut gaat alleen in het geheugen. Aan het eind van de minuut verwerkt de app per topic één keer de nieuwste waarde. Een klapperende sensor kost zo hooguit ±60 verwerkingen per minuut, en de andere waarden lopen hooguit een minuut achter.
- **Eén verwerking tegelijk per station.** Wachtende berichten worden per topic samengevoegd: alleen de nieuwste waarde blijft staan. De wachtrij is daardoor nooit langer dan het aantal sensoren.
- **Alleen echte wijzigingen.** De app zet een waarde alleen als die anders is dan de huidige. Hetzelfde geldt voor de voorspelling, het accupercentage, mist en gladheid. "Laatst gezien" slaat de app hooguit één keer per minuut op.
- **Fouten per bericht worden afgevangen.** Een vreemde waarde laat de app niet meer vallen; hij komt in het log.
- `<naam>/debug` en `<naam>/switch/...` verwerkt de app niet: hij abonneert zich er niet op.

**Wat er daarna nog misging (15:40–15:59 UTC) en wat 1.3.2 ook verandert.** Na een herinstallatie om 15:40 verwerkte de app 19 minuten lang niets. De stations stuurden wel; Homey zette ze na 15 minuten op "niet beschikbaar". Oorzaak: een fout in de nieuwe wachtrij. Startte een apparaat terwijl de app nog geen MQTT-berichten had (verbinding nog niet klaar), dan bleef de wachtrij als "bezig" staan en verwerkte hij daarna niets meer, tot een herstart. Bij de installatie van 14:59 ging het goed, omdat de cache dankzij het klapperende station toen nooit leeg was. De wachtrij staat nu los in `lib/latestqueue.js`, met tests voor precies dit geval.

**Verbinding met de broker:**

- Valt de verbinding weg, of lukt de eerste poging niet, dan probeert de app het elke **5 s** opnieuw.
- Bij **elke** verbinding abonneert de app zich opnieuw. De broker stuurt dan de retained waarden opnieuw, zodat de apparaten bijkomen zonder dat de app opnieuw hoeft te starten.
- Elke verbindingswijziging komt in het log: `connected`, `subscribed`, `offline`, `closed`, `reconnecting`, `error` (bijv. `ECONNREFUSED`).
- Een apparaat wordt pas "niet beschikbaar" na 3 gemiste rondes. Sinds 1.3.3 is dat minstens 15 minuten, zie hieronder.
- Getest door een test-broker 60 s te stoppen terwijl de app draait. Ook getest met een app die start terwijl de broker uit staat. In beide gevallen kwam de volgende ronde binnen zonder herstart.
- Sinds 1.3.4 wacht de app 5 → 10 → 20 → 30 s tussen pogingen en logt hij alleen wijzigingen, zie "Robuustheid (sinds 1.3.4)".

**CPU-waarschuwingen bij de MQTT-server-app.** Die kwamen van het station zelf in de OTA-modus: elke 30 s alle waarden plus de hele debug-log op `<naam>/debug`. Ze stopten zodra OTA uit ging. Laat OTA dus niet langer aan staan dan nodig.

**Advies voor de firmware.** Het klapperen zelf lost de app niet op. Het blijft de broker en WiFi belasten, en de accu van het station. Zet in ESPHome een filter op de Laden-binary_sensor, bijvoorbeeld:

```yaml
binary_sensor:
  - platform: gpio
    name: laden
    filters:
      - delayed_on_off: 10s
```

Of geef de CHRG-ingang een pull-up (de TP4056 heeft een open-drain-uitgang).

## Beschikbaarheid (sinds 1.3.3)

**Wat er op 28 november 2026 misging.** Rond 09:12–09:17 UTC stond meetstation-1 in Homey op "niet beschikbaar", terwijl het station gewoon werkte. De ESP-log van 07:28–09:19 UTC laat zien dat **elke ronde verbonden was**: er waren geen mislukte rondes. Het station stond in "Accu vol (1 min)" en sliep om de 13–20 minuten na één ronde met "Normaal (5 min)" 5 minuten. De melding viel in zo'n gewone slaap van 5 minuten: na de ronde van 09:12:20 UTC (4,04 V, "Normaal (5 min)") tot de volgende ronde om 09:17:26. De app rekende toen nog met 3 × de interval, en in de 1-minuutstand is dat maar 3 minuten. Het apparaat ging dus in dat gat op niet beschikbaar. Dat kan alleen als de modus van die ronde de app niet of te laat bereikte, of als de controle nog een oude modus ("Accu vol (1 min)") gebruikte. Welke van de twee het was, is niet meer na te gaan: 1.3.2 logde daar niets over.

**Wat 1.3.3 verandert:**

| Modus | Grens tot 1.3.2 | Grens sinds 1.3.3 |
|---|---|---|
| Accu vol (1 min) | 3 min | 15 min |
| Normaal (5 min) | 15 min | 15 min |
| Accu laag (15 min) | 45 min | 45 min |
| OTA (30 s) / onbekend | 45 min | 45 min |

- **Grens = 3 × de interval, maar nooit korter dan 15 minuten.** Een slaap van 5 minuten valt daar altijd binnen, ook als de app nog de oude modus "Accu vol (1 min)" kent, of als een ronde geen modusbericht stuurt. Er is een test voor precies dat geval: laatste modus "Accu vol (1 min)", een ronde met alleen sensorwaarden, daarna 5 minuten stilte. Het apparaat blijft beschikbaar (tot 15 minuten).
- **Eén logregel bij elke wissel**, met de tijd van het laatste bericht, de modus waarmee de app rekende, het laatste modusbericht (tijd, live of retained) en de grens. Bijvoorbeeld:
  - `Unavailable: last message 09:12:21 (meetstation_modus, 15.2 min ago), modus "Normaal (5 min)" (last modus message 09:12:21: "Normaal (5 min)"), limit 15 min, 0 message(s) waiting`
  - `Available again: message on measure_temperature, silent 16 min since 09:12:21, modus "Accu vol (1 min)" (last modus message ...)`

  Kwam een modus te laat of helemaal niet, dan is dat de volgende keer aan het laatste modusbericht te zien.
- **Elke 15 minuten een statusregel per station:** het aantal ontvangen berichten (live en tegengehouden), het laatste live bericht, de modus op de broker, en van het apparaat het laatste live bericht, de wachtrij en of het beschikbaar is. Zo is te zien of de app niets ontving, of wel ontving maar niet verwerkte.
- **Waarschuwing bij een trage aanroep:** duurt de verwerking van één bericht (de aanroepen naar Homey) langer dan 30 s, dan komt er één regel in het log. De wachtrij blijft wachten en gaat daarna gewoon verder.

## Robuustheid (sinds 1.3.4)

Uit een code-review op 28 november 2026. Niets hiervan verandert de apparaten, hun `data` of het app-ID: Insights en Flows blijven.

- **Een ongeldige poort laat de app niet meer crashen.** In 1.3.3 gooide mqtt.js bij bijvoorbeeld poort 99999 meteen een fout (`ERR_SOCKET_BAD_PORT`). In een timer crashte de app daardoor, en bij het starten crashte hij elke keer. Nu controleert de app de instellingen eerst en meldt hij "De poort … is niet geldig". Gooit het aanmaken van de verbinding toch nog een fout, dan probeert hij het later opnieuw.
- **Opnieuw verbinden: 5 → 10 → 20 → 30 s.** Na een geslaagde verbinding begint de wachttijd weer bij 5 s. De app maakt bij elke poging een nieuwe client: mqtt.js verbindt niet zelf opnieuw (`reconnectPeriod: 0`).
- **Alleen loggen als de status verandert.** Een uitval van een uur geeft drie regels, geen 720: `MQTT connection to … lost`, `MQTT not connected to …: ECONNREFUSED` en `MQTT connected again after … s (attempt …)`.
- **Een publish kan niet meer blijven hangen.** OTA aan/uit en het wissen van retained berichten falen na 10 s zonder bevestiging. Valt de verbinding weg terwijl een publish wacht, dan faalt die meteen.
- **Timers en MQTT-gebeurtenissen zijn afgeschermd.** Een fout daarin komt in het log en laat de app niet vallen.
- **Starten van een apparaat:** elke stap vangt zijn eigen fout af. Lukt het toevoegen van één waarde niet, dan krijgt het apparaat toch berichten en blijft de beschikbaarheidscontrole lopen; de app probeert de waarde bij het volgende bericht opnieuw toe te voegen. Gaat er toch iets onverwachts mis, dan staat het apparaat op niet beschikbaar met de reden.
- **Sensoren opnieuw zoeken loopt via de wachtrij** van het apparaat. Een bericht dat tijdens het herstellen binnenkomt, wacht tot het klaar is en kan dus geen waarde halverwege terugzetten.
- **Broker weg:** het apparaat meldt dan "Geen verbinding met de MQTT-broker" in plaats van "Geen gegevens sinds …". De grens blijft 3 × de interval, minstens 15 minuten.
- **Een waarde die Homey niet kan zetten**, telt niet meer als gewijzigd: er gaat dan geen Flow-trigger af.

## Accupercentage

De stations sturen alleen de accuspanning. De app rekent die om naar een percentage (`measure_battery`, met Insights). Elk station heeft één Li-ion-cel (18650). Tussen deze punten rekent de app lineair; het resultaat is afgerond op hele procenten en begrensd op 0–100:

| Accuspanning | Percentage |
|---|---|
| ≥ 4,20 V | 100 % |
| 4,10 V | 90 % |
| 4,00 V | 78 % |
| 3,90 V | 63 % |
| 3,80 V | 40 % |
| 3,70 V | 12 % |
| 3,60 V | 4 % |
| ≤ 3,40 V | 0 % (de 3,3 V-regelaar houdt het niet meer) |

Voorbeelden: 3,94 V → 69 %, 4,05 V → 84 %. De tabel staat als één constante (`BATTERY_CURVE`) in `lib/battery.js` en is daar bij te stellen.

- **Ruis:** de ADC van de ESP32-C3 schommelt per meting ±0,02 V; tussen 3,7 en 3,9 V is dat ±5 %. De app neemt daarom het gemiddelde van de laatste 3 geldige metingen (`nan` telt niet mee). Dat gemiddelde staat alleen in het geheugen en begint na een herstart van de app opnieuw.
- **Het is een schatting (±10 %).** De tabel geldt voor de rustspanning. De firmware meet vóór de WiFi zendt, dus nagenoeg onbelast. Tijdens laden (zon op het paneel, of Laden = aan bij de v1.2) is de spanning hoger en het percentage te hoog. De app corrigeert dat niet. Het eerlijkste getal zie je 's ochtends vroeg, voordat de zon laadt.
- **Geen accu-alarm meer.** Homey staat niet toe dat een apparaat zowel een percentage (`measure_battery`) als een accu-alarm (`alarm_battery`) heeft. Daarom is het accu-alarm, met zijn instellingen 3,5/3,8 V, weggehaald. Wil je een melding bij een lege accu, maak dan een Flow met "Accu is veranderd" en een voorwaarde op het percentage (bijv. kleiner dan 15 %).
- Homey toont als batterijsoort "Overig": een losse 18650 staat niet in de lijst van Homey.

## Weersvoorspelling

Het station meet alleen; de app maakt de voorspelling, omdat alleen de app de geschiedenis heeft.

- **Drukgeschiedenis:** de app bewaart per apparaat de luchtdruk op zeeniveau van de laatste 7 uur, in de device store, zodat die een herstart overleeft. Hij bewaart hoogstens één meting per minuut, en schrijft de geschiedenis hoogstens elke 5 minuten weg en bij het stoppen van de app (sinds 1.3.4; daarvoor bij elk drukbericht, in OTA-modus elke 30 s).
- **Drukverandering 3 uur:** de nieuwste meting min de meting die het dichtst bij 3 uur eerder ligt (minstens 2,5 uur oud).
  - Dalend: minder dan −1,6 hPa/3 uur.
  - Stijgend: meer dan +1,6 hPa/3 uur.
  - Anders: gelijk.
  - Snel dalend: minder dan −3,0 hPa/3 uur.
- **Voorspelling (Zambretti):** formules zonder windcorrectie, met de luchtdruk begrensd op 950–1050 hPa.
  - Dalend: Z = 127 − 0,12·P (Z 1–9). In de winter (oktober–maart) één stap slechter.
  - Gelijk: Z = 144 − 0,13·P (Z 10–19).
  - Stijgend: Z = 185 − 0,16·P (Z 20–32). In de zomer (april–september) één stap beter.
  - Z wordt een letter A–Z met een van de 26 klassieke Negretti & Zambra-teksten, vertaald naar het Nederlands (bijv. "Mooi, stabiel", "Wisselvallig, later regen", "Onstuimig, veel regen"). Letters en teksten zijn gecontroleerd tegen twee open-source implementaties (3KUdelta/Solar_WiFi_Weather_Station en tfilo/weewx-zambretti). De constanten in de formules verschillen per bron; deze app gebruikt de gangbare 127/144/185-variant.
- **Te weinig gegevens:** tot er een meting van 2,5 uur oud is, toont het apparaat "Nog te weinig gegevens".
- **Kans op mist/dauw:** T − Td ≤ 2 °C en luchtvochtigheid ≥ 90 %.
- **Kans op gladheid/rijp:** T ≤ 1 °C en (T − Td ≤ 2 °C of Td ≤ 0 °C).

**Hoe goed is het?** Zambretti is een eenvoudige lokale verwachting voor ongeveer 6–12 uur vooruit. Volgens de meeste bronnen klopt hij in ongeveer 70–80 % van de gevallen, en minder goed bij buien. Wind, neerslagradar en weermodellen gebruikt hij niet. De officiële verwachting blijft het KNMI-apparaat in Homey.

## Dagstatistiek (sinds 1.4.0)

De app houdt per dag de laagste en hoogste temperatuur bij, met het tijdstip. Een dag loopt van middernacht tot middernacht in de tijdzone van Homey; de dagen van 23 en 25 uur rond de zomertijd tellen gewoon mee. Alleen live metingen tellen, geen bewaarde (retained) berichten.

- **Op het apparaat:** Max. vandaag en Min. vandaag (tot nu toe, zonder Insights), Max. gisteren en Min. gisteren (met Insights: één waarde per dag), Soort dag en Hittegolf.
- **Om middernacht** sluit de app de dag af, ook als het station dan stil is (binnen 30 s na 00:00). De trigger **Dag afgesloten** geeft `max`, `max_tijd`, `min`, `min_tijd` (HH:MM), `dagsoort` en `volledig`. Sinds 1.4.1 staan Max./Min. gisteren dan al op de nieuwe waarden, zodat een Flow die op deze trigger start ze kan gebruiken.
- **Volledig:** een dag waarop in totaal meer dan 3 uur geen meting binnenkwam (een gat telt vanaf 20 minuten; de traagste modus meet elke 15 minuten), is onvolledig. Dat gebeurt ook als de app midden op de dag voor het eerst start. In het log: `Day 2026-11-28 closed: min -1.2 at 06:00, max 12.4 at 14:00, Vorstdag, complete (0 min without data)`.
- **Herstart:** de dag staat in de device store (hoogstens elke 5 minuten, bij het afsluiten van een dag en bij het stoppen weggeschreven), dus een herstart laat minimum en maximum doorlopen. Was de app over middernacht uit, dan sluit hij de oude dag bij de start af; is dat niet gisteren, dan blijven de waarden van gisteren leeg en komt er geen trigger.
- **Beschadigde opslag** (sinds 1.4.1): de app controleert de opgeslagen dagen bij het starten en laat weg wat niet klopt; is vandaag beschadigd, dan begint hij een nieuwe dag. In 1.4.0 kon één foute waarde de dagstatistiek blijvend laten falen, met een fout bij elke temperatuur en elke 30 s. Gaat er in de dagstatistiek toch iets mis, dan worden mist, gladheid en nachtvorst gewoon bijgewerkt.
- **Code:** de toestand en de beslissingen (dag wisselen, soort dag, hittegolf) staan in `lib/daytracker.js`, de rekenregels in `lib/daystats.js`; het apparaat toont de waarden en start de Flows.

### Soort dag (KNMI)

| Soort | Grens | Dagwaarde |
|---|---|---|
| Vorstdag | minimum onder 0 °C | Min |
| IJsdag | maximum onder 0 °C | Max |
| Warme dag | maximum 20 °C of meer | Max |
| Zomerse dag | maximum 25 °C of meer | Max |
| Tropische dag | maximum 30 °C of meer | Max |

Waarden worden eerst op 0,1 °C afgerond, zoals het KNMI doet (24,96 telt als 25,0). Het apparaat toont de meest opvallende: hooguit één koude (ijsdag, anders vorstdag) en één warme (tropisch, anders zomers, anders warm), bijvoorbeeld "Vorstdag · warme dag"; anders "Gewone dag". De voorwaarde **Vandaag is een …** is ruimer: een tropische dag is ook een zomerse en een warme dag, een ijsdag ook een vorstdag. De trigger **Soort dag is veranderd** gaat af als de soort tijdens de dag verandert, niet bij de eerste meting na middernacht.

Het KNMI meet officieel in De Bilt op 1,5 m hoogte in de schaduw; dit zijn de waarden van je eigen tuin.

### Hittegolf (KNMI)

Minstens 5 dagen achter elkaar met een maximum van 25 °C of meer, waarvan minstens 3 met 30 °C of meer. De app kijkt om middernacht naar de reeks warme dagen die met de afgesloten dag eindigt (hij bewaart 14 dagen). Eenmaal begonnen, duurt de hittegolf tot de eerste dag onder 25 °C, ook als hij langer dan 14 dagen duurt. Een dag waarvan niets bewaard is (app uit), breekt de reeks. Triggers: **Hittegolf begint** en **Hittegolf eindigt**; voorwaarde: **Er is een hittegolf**.

## Kans op nachtvorst (sinds 1.4.0)

Een waarschuwing vooraf voor de komende nacht, naast **Kans op gladheid** (dat gaat over nu). In een heldere, windstille nacht zakt de temperatuur tot ongeveer het dauwpunt.

- **Wanneer:** van zonsondergang tot zonsopkomst. De app rekent de tijden zelf uit met de locatie van Homey (daarom vraagt 1.4.0 die toestemming). Zonder locatie: van 18:00 tot 08:00. Sinds 1.4.1 rekent hij met de zonnedag rond het moment in plaats van de UTC-dag; in Nederland verandert dat niets, maar ver van Greenwich telde de ochtend anders als nacht (in Auckland om 10:00).
- **Aan** (alleen 's nachts):
  - dauwpunt ≤ 1 °C **en** temperatuur ≤ 6 °C **en** de luchtdruk daalt niet sneller dan 1 hPa per 3 uur (snel dalende druk betekent meestal wolken en wind, dus minder uitstraling), **of**
  - de temperatuur is al ≤ 1 °C.

  De luchtdruk telt alleen mee als het station die meet en de laatste meting hooguit 30 minuten oud is.
- **Uit:** als het dauwpunt boven 2 °C komt, of 2 uur na zonsopkomst. In die 2 uur na zonsopkomst gaat hij niet meer aan.
- **Stil station:** op oude waarden gaat het alarm niet aan; overdag gaat het wel uit.
- **Trigger:** **Kans op nachtvorst begint**, met `temperatuur` en `dauwpunt`. In het log: `Night frost risk on: night, temperature 4, dew point 0.3, pressure change 0.4 hPa/3 h`.

**Grenzen:** wind meet het station niet, dus een heldere maar winderige nacht geeft soms vals alarm. Vlak boven het gras (grondvorst) is het vaak 3–5 °C kouder dan op sensorhoogte; daarom zijn de grenzen ruim.

## Flowkaarten

| Soort | Kaart | Token |
|---|---|---|
| Trigger | Update modus is veranderd | `modus` |
| Trigger | Voorspelling is veranderd | `tekst` |
| Trigger | Luchtdruk daalt snel (< −3,0 hPa/3 uur) | `drukverandering` (hPa/3 uur) |
| Trigger | Kans op gladheid begint | – |
| Trigger | Kans op mist begint | – |
| Trigger | Dag afgesloten (net na middernacht) | `max`, `max_tijd`, `min`, `min_tijd`, `dagsoort`, `volledig` |
| Trigger | Soort dag is veranderd | `dagsoort` |
| Trigger | Hittegolf begint / Hittegolf eindigt | – |
| Trigger | Kans op nachtvorst begint | `temperatuur`, `dauwpunt` |
| Voorwaarde | Vandaag is (geen) … (vorst-, ijs-, warme, zomerse, tropische dag) | – |
| Voorwaarde | Er is (geen) hittegolf | – |
| Voorwaarde | Voorspelling is (niet) … (keuze uit de 26 teksten) | – |
| Voorwaarde | OTA staat aan/uit | – |
| Actie | Zet OTA aan/uit | – |

De standaardkaarten (temperatuur veranderd, accu veranderd enz.) komen er vanzelf bij.

De MQTT Client-app met de advanced flow "Meetstation-mini MQTT.V01" blijft los hiervan bestaan.
