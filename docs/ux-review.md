# Kns · UX-gjennomgang

## Prøv endringene i Kns

Åpne `:tools start-investigate` for en [veiledning i appen](tools.md#start-investigate). Skjermbildene under viser appen med testdata.

| Arbeidsoppgave | Slik gjør du det |
|---|---|
| [Undersøk en feil](img/ux-review/implemented-queue.png) | Åpne `:faults`, bla med `j/k` og trykk `p` for forrige kjøring. `Esc` gir deg forklaringen tilbake på samme rad. `o` grupperer etter eier. |
| [Behold oversikt over to klynger](img/ux-review/implemented-split.png) | Klikk på feiltallet i topplinjen. Når panelet viser en annen klynge, åpnes feilkøen for klyngen som rapporterte tallet. |
| Finn det som endret seg | Trykk `b` i feilkøen før en utrulling og `v` for å sammenligne etterpå. Sammenligningsgrunnlaget forsvinner når du avslutter appen. I den fulle tidslinjen fester og frigjør `t` et tidspunkt. |
| [Gjenta undersøkelsen på en annen tjeneste](img/ux-review/implemented-layout.png) | Velg en Deployment og kjør `:inspect`. Bekreft oppsettet og lagre med `Mod+Shift+L`. Velg en annen Deployment og åpne det lagrede oppsettet med `:layout <navn>`. Sjekk klyngen og målene i forhåndsvisningen. |

## Opprinnelig gjennomgang før endringene

**Start med spørsmålet «Hvorfor feiler tjenesten min?»** Kns kan allerede finne feil, forklare dem, hente logger og vise hva som endret seg. I dag må brukeren selv holde styr på hvilken klynge tallet gjelder, hvilke objekter som mangler i listen og hvilken del av en lang logglinje som er viktig. Jeg ville brukt neste iterasjon på å få de leddene til å henge sammen.

[Prøv forslaget i nettleseren](ux-prototype.html) · Åpne filen lokalt. Bruk pilene, `p`, `H` og `Esc`, søk etter `shop/orders`, eller prøv å velge en Secret i eksporten. Skissen bruker fiktive data og fungerer uten nett. I gjennomgangen betyr `Mod` ⌘ på Mac og Ctrl på Windows. Store bokstaver som `W` betyr Shift + bokstaven.

## Hva jeg ville prioritert

| Rekkefølge | Før (Before) | Forslag (After) | Gevinst og omfang |
|---|---|---|---|
| 1. Riktig mål | Helsetall og feilvisning kan gjelde ulike klynger. En GitOps-advarsel kuttes i delt visning. Manuell eksport avviker fra guiden. | Bind tall til kontekst. Vis mål og konsekvens før bekreftelse. La brukeren velge hvilke hemmeligheter som skal følge med. | Færre feilvalg. Tre avgrensede endringer, med egne regresjonstester. |
| 2. Finn objektet | `shop/orders` er synlig som treff, men kan ikke brukes som søkeord. Et objekt som står på skjermen kan forsvinne fra søket ved begrenset tilgang. | Søk i synlige objekter først. Match navn, type og namespace sammen. Vis hvor det er søkt. | Treffsikkerhet for daglig arbeid. Kan deles i søkelogikk og datainnhenting. |
| 3. Undersøk | Feiltallet leder til én ressurstype. Lesing av en logg kan kreve panelbytte, leting og navigering tilbake. | En feilkø med tydelige antall og en forhåndsvisning som følger valget. Vis siste relevante endring sammen med beviset. | Kortere vei gjennom flere feil. Større grep som bør testes før full utbygging. |
| 4. Gjenta | Et oppsett for én tjeneste krever tilpasning for å undersøke en annen. | Lagre en eksisterende panelkombinasjon med «valgt workload» som variabel. | Gjør favoritter og oppsett nyttige på tvers av tjenester. Prøv med ett skrivebeskyttet oppsett først. |

**Behold** tabellen som startpunkt, `:` for presise kommandoer, `/` for lokalt filter, snarveiene som kan tilpasses, historikken per panel og den stabile markøren under oppdateringer. `+ W` med `j/k` er allerede en rask måte å bla gjennom diagnoser på. En erfaren bruker skal kunne fortsette å jobbe nøyaktig slik. La `!` fortsatt bety «feil i denne tabellen».

[![Klikkbar skisse med feillisten, diagnosen og siste endring i samme vindu](img/ux-review/prototype.png)](ux-prototype.html)

## 1. Riktig klynge og riktig antall

[Se skjermbildet med default og staging](img/ux-review/stagfaults.png) · [Se feillisten med diagnose](img/ux-review/crash.png)

| Før (Before) | Forslag (After) |
|---|---|
| I fanen `default` brukte jeg `:pods @staging` og klikket «12 failing». Tallet gjaldt `default`. Panelet åpnet `staging` med 26 rader. Dermed undersøkte jeg en annen klynge enn den som meldte om feil. | Merk knappen med klyngen når fane og panel er ulike. Send konteksten fra den viste helsemålingen helt frem til åpningen. Gå til et passende panel i den konteksten, eller åpne ved siden av. Behold det andre panelet. |
| I én måling i `default` viste toppen **12 failing**, sidefeltet **21** og den åpne listen **16**. Alle tre stemte hver for seg. | Skill feil og varsler. Klikk på «12 failing» gir bare feil og viser fordelingen «Pods 9 · Deployments 3». «9 warnings» åpner de øvrige. La brukeren velge begge. |
| En tom helseindikator kan også bety at innsyn mangler. Ved første åpning av `team-test` fikk jeg «Forbidden» for alle namespaces. En eksplisitt `:deploy shop` virket. | Vis «Limited access · choose namespace», med kjente, tillatte alternativer. Ved delvise data vis «Partial» og hva som mangler. Ved brudd vis tidspunkt for siste bekreftede data. |

Slik hang tallene sammen i `default`. Testdataene endrer seg underveis.

| Ressurstype | Feil | Varsler | Sum |
|---|---:|---:|---:|
| Pod | 9 | 7 | 16 |
| Deployment | 3 | 2 | 5 |
| Alle | 12 | 9 | 21 |

**En liten første leveranse** er en velger med antall per type og alvorlighet. [Helsekontrakten](../src/ipc/contract/health.ts) har antall per namespace, uten objektnavn. [Dagens valg](../src/status/health-model.ts) prioriterer pods hvis én pod har et avvik, og [åpningen](../src/status/faults.ts) arver kontekst fra fokusert panel. Bruk [målingens kontekst](../src/status/health.ts) og en eksplisitt alvorlighetsgrad i tabellen. Bruk samme regel for topplinjen, sidefeltet og «Needs attention». En samlet liste med navn og eier krever egne data mens visningen er åpen.

**Test** med to klynger som begge har `shop/orders`, men ulike feil. Bytt fokus mens data kommer inn. Et gammelt tall skal aldri føre til et nytt mål. En feilretting underveis skal oppdatere antallet uten at markøren hopper til et annet objekt.

## 2. Vis konsekvensen før handlingen

[Se eksportdialogen](img/ux-review/envexport.png) · [Se review i et halvt vindu](img/ux-review/review.png)

| Før (Before) | Forslag (After) |
|---|---|
| `:deploy shop` → `orders` → `E` → `Mod+S` viste **14 valgte nøkler, 9 fra Secrets**. Verdiene var maskert i tabellen. Dialogen advarte om klartekst. [Startguiden](../src/hub/guides.ts) sier at hemmeligheter må krysses av først. | Start et **nytt manuelt** utvalg med 5 vanlige nøkler og 0 av 9 hemmeligheter. Vis «5 keys · 9 secrets excluded» hele veien. La brukeren velge enkeltfelt ved navn og se det faktiske antallet i filen eller på utklippstavlen. |
| Forslag om Kafka-gruppe, omskrevne porter og hemmeligheter står på tre ulike steder i flyten. | Samle oppsummeringen ved eksport. Vis for eksempel «3 forwards · consumer group orders → orders-local-me · 0 secrets». Skill foreslått og faktisk valgt overstyring. |
| Etter redigering av `shop/orders` og vellykket dry run fikk jeg «Managed by Argo CD … its next sync (…» rett over «Apply». Den avgjørende delen om tilbakestilling var utenfor synlig tekst. | Vis «Argo CD may revert this change at the next sync» først. Egen linje for «default / shop / Deployment orders» og «Change in Git» når kilden er kjent. Bryt lange meldinger. Gi tastaturtilgang til full tekst og neste endring i diffen. |
| `:datastores all` viste både Aurora writer og reader. Med Activity åpent ble «Aurora rea…» og begge vertsnavn kuttet. Detaljen under og tilkoblingsdialogen ga hele navnet. | Gi «Writer» og «Reader» en fast plass. Kutt midten av verten før rollen forsvinner. Skill endepunktets rolle, klientens skrivetilgang og eventuell opprettelse av relay-pod. |

[Utvalget](../src/dev/model.ts) og [dialogen](../src/dev/ExportDialog.tsx) gjelder vanlig manuell eksport. Agentforespørsler og monterte filer har egne valg. Bevar eksplisitte valg i lagrede oppsett. For eldre oppsett uten et eksplisitt valg bør brukeren få se og godkjenne listen ved neste eksport. Test fil, utklippstavle, lagret oppsett og agent hver for seg. Hold bekreftelser, rettighetssjekker og dry run intakte. [Review](../src/views/doc/DocView.tsx) bruker [én tekstlinje med avkorting](../src/views/doc/doc.css) også ved serverfeil.

## 3. Søk slik brukeren leser

[Se orders i tabellen og søket samtidig](img/ux-review/teamsearch.png)

| Før (Before) | Forslag (After) |
|---|---|
| `Mod+K` → `orders` ga `shop/orders` som første treff i `default`. Søkene `shop/orders`, `orders shop` og `deploy orders` ga «No matches». `shop orders` ga en hjelpeside. | Match den viste stien ordrett. Del fritekst i ord som kan treffe ulike felt i valgfri rekkefølge. Prioriter eksakt sti og navn før omtrentlige treff i hjelpetekst. Vis alltid type og namespace. |
| I `team-test` var `orders` synlig i `:deploy shop`. Samme søk fant bare verktøy. | Søk først i panelets tilgjengelige data, deretter i tilgjengelige namespaces i samme kontekst. Vis «Searching shop only» ved begrensninger og skill manglende tilgang fra null treff. |
| `logs orders` ga ingen treff. `orders logs` ga «Tools: MCP server». | Tilby «Logs · Deployment shop/orders» som eksplisitt lesetreff. Når navnet er tvetydig må mål velges. Ordinært objekttreff skal fortsatt åpne tabellen på riktig rad. |
| [Paletten](../src/palette/Palette.tsx) kobler til [objektkilden](../src/palette/objects.ts) ved åpning også for tomt søk, favoritter og rene handlinger. Grensen på to tegn styrer hvilke objekter som vises. | Ingen nye objektabonnementer for `>`, `?`, `'`, kommandoer eller tomt søk. Gjenbruk tabellens øyeblikksbilde. Start bredere oppslag ved behov og bevar valgt objekt-ID når sene svar endrer rekkefølgen. |

Koden sammenligner hele søket med [ett felt om gangen](../src/palette/fuzzy.ts). Objektkilden prøver opptil 14 ressurstyper og tar første øyeblikksbilde per type. Mål antall nye abonnementer og tid til første relevante treff før og etter endringen. Bruk [tabellens logikk for begrenset tilgang](../src/catalog/teamwide.ts) også i paletten. Unngå å be om ekstra rettigheter. For å åpne logger må handlingen bindes til valgt **kontekst, type, namespace og UID**. Hvis objektet er borte, si det. Ingen automatisk overgang til første rad.

**Akseptansetest** med kald og varm palett, tre like navn, trege svar i omvendt rekkefølge og en tilbaketrukket tilgang. Piltast ned og så Enter skal åpne akkurat den raden brukeren valgte. Begrens direkte handlinger i fritekst til lesing.

## 4. Feilsøk uten å miste raden

**Forslaget i [prototypen](ux-prototype.html)** bygger på det som fungerer i `+ W`. Venstre panel viser hva som er berørt. Høyre viser hva vi vet, når feilen begynte og hva vi bør sjekke nå. Når brukeren åpner en tidligere logg i forhåndsvisningen, går `Esc` tilbake til forklaringen med samme rad. Alle paneler blir stående.

| Før (Before) | Forslag (After) |
|---|---|
| I listen åpnet `W` diagnosen på samme plass. `+ W` beholdt listen, med tastaturfokus til venstre. `Enter` der åpnet podens containere. | Gjør «Undersøk ved siden av» synlig med den faktiske tastebindingen. Vis «Following pane 1» og en tydelig markering av hvilket panel som mottar tastetrykk. Bevar hva Enter gjør i vanlige tabeller. |
| I fullskjerm på en CrashLoop var første bevis et felt. `Enter` på funnet åpnet YAML. I delt visning var 4 av 5 bevislinjer avkortet, blant annet en logg med 398 tilgjengelige CSS-piksler for 1035 piksler tekst. | Skriv «Open YAML» eller «Previous logs» på målet. Vis hendelsesgrunn, kort klokkeslett, container og lesbar melding før rå JSON. Tilby hele linjen med tast og mus. Foreslå `p` der det finnes en tidligere kjøring. |
| `p` fra en podrad er allerede korteste vei til forrige logg. Ved gjennomgang av flere objekter må man samtidig holde rede på hva som har skjedd i hvert panel. | La et eget, valgfritt inspeksjonspanel følge raden. Når brukeren åpner en strøm for videre analyse, fest den til riktig UID. Aldri bytt ut aktive logger, terminaler eller endringer uten et bevisst valg. |
| Én feil i en deployment kan gi mange rader. En rollout og en feil samtidig kan se ut som årsak og virkning. | Tilby «Group by owner» med antall berørte objekter og mulighet til å folde ut. Koble via faktiske eierrelasjoner i samme kontekst. Merk hendelser i tidsrekkefølge, og skill bekreftede funn fra hypoteser. |

[Diagnosemodellen](../src/diag/why-model.ts) kan allerede åpne felt, hendelser og logglinjer. [Visningen](../src/diag/WhyView.tsx) har egne neste steg når ingen årsak finnes. Bruk samme mønster når det **finnes** funn. Eksempler på neste steg er forrige logg ved CrashLoop, pull-hendelsen ved ImagePullBackOff og planleggingshendelser ved Pending. Ved manglende loggtreff bør originalt utdrag og tidspunkt stå igjen.

**Unngå ekstra last.** Bytt markør umiddelbart. Vis bare diagnosen for riktig kontekst og objekt. Ved rask blading kan mellomliggende oppslag utgå. Avbryt eller ignorer utdaterte svar. Hent eierkjeden bare ved gruppering og unngå én forespørsel per rad. En ukjent eier er en egen rad. Kjør aldri en probe eller en endring som bivirkning av å flytte markøren.

## 5. Gi arbeidsflaten plass til data

[Se overlapp ved 1024 px](img/ux-review/compact.png)

| Før (Before) | Forslag (After) |
|---|---|
| Ved 1024 px overlappet knappene for helse og Tools med 36 px. Ved 900 px strakte helseknappen seg 73 px forbi starten på Tools. Ved 864 px ble søkefeltet til et ikon og overlappen forsvant. | La [søkefeltet](../src/shell/shell.css) gi fra seg bredde tidligere. Reserver plass til aktiv kontekst, helse og Activity. Flytt sjeldnere vindushandlinger til «More» etter faktisk plass. |
| Ved 1366 px telte jeg 18 handlinger fra filter til oppdater i podhodet. På en rad lå ytterligere åtte handlinger og «More» over blant annet IP og node. | Behold filter og feilvalg. Vis «Why», «Logs», «Shell» og «More» på faste plasser for pods. Gi `p` en synlig plass når det er relevant. Hold sletting i en navngitt meny. La celleinnholdet være lesbart også når pekeren er over raden. |
| Med `+ W` var «CrashLoo…» og «37…» synlig samtidig som CPU og minne fortsatt tok plass. | Gi [kolonnene](../src/table/columns.ts) et eget standardoppsett for feilvisningen. Prioriter forståelig navn, namespace, full årsak og antall omstarter. Respekter festede kolonner. Vis tidspunkt og øvrige målinger i detaljen. |
| To markerte rader → `/qwertyzz` → Enter. Tomtilstanden sa at Esc fjerner filteret. Første Esc fjernet usynlige markeringer. Andre Esc fjernet filteret. | Vis «2 marked outside filter» og riktig neste steg fra [samme Esc-regler](../src/table/actions.ts). La skjulte markeringer forbli utenfor massehandlinger. Vis en egen knapp som fjerner filteret direkte. |
| Ved `j` flyttet [raden](../src/table/Row.tsx) den visuelle markøren, mens DOM-fokus ble på panelet. Ingen aktiv rad var knyttet til [grid](../src/table/Grid.tsx). `aria-selected` beskrev massemerking. | Skill fokus og merking. Gi aktiv rad en stabil ID. La tabellen få fokus og peke på raden med `aria-activedescendant`, også ved virtualisering. Kontroller med VoiceOver og NVDA at egen navigasjon gir navn og status uten opplesing av hver bakgrunnsoppdatering. |
| `:tools` viste 41 oppføringer og startveier for lokal utvikling og agent. Hjelpen i Mac-visningen viste både ⌘-brikker og «Ctrl+K» i eksempelteksten. | Legg «Investigate a failing workload» først ved feil. Hent eksempelbindinger fra samme register som brikkene. Vis stien «feil → forklaring → logg → tilbake» direkte på gjeldende objekt. |

## 6. Tre eksperimenter etter grunnarbeidet

| Før (Before) | Eksperiment (After) | Slik avgjør vi om det er nyttig |
|---|---|---|
| En kjent feil fyller listen hver gang. | **Siden sist.** Ta et lokalt øyeblikksbilde av status, omstarter og revisjon ved starten av en vakt eller rett før en deploy. Vis «ny», «endret», «fortsatt feil» og «frisk igjen». Merk perioder uten data som «ukjent». | Kan brukeren finne den ene nye feilen blant 20 gamle uten å skjule eksisterende feil permanent? |
| Et lagret oppsett har konkrete ressurser. | **Bruk samme oppsett på en ny tjeneste.** Lagre eksempelvis «pods for denne deploymenten + Why på valgt pod + siste rollout». Velg et annet workload og forhåndsvis hvordan panelene vil bli bundet. Gjenbruk favoritter, oppsett og eksisterende følgelenker. | Kan to tjenester undersøkes etter hverandre uten ny filtrering eller nye løse paneler? Utelat shell, eksport og skrivende handlinger. |
| `H`, logger, relasjoner og diff har hver sin tidsramme. | **Fest et tidspunkt.** Velg første restart. La tilknyttede, skrivebeskyttede paneler vise hendelser, tilgjengelig loggutdrag og nærmeste tidligere revisjon rundt samme tidspunkt. Vis hull i datagrunnlaget og en synlig vei tilbake til nåtid. | Kan brukeren peke på siste observerte endring og første feil og skille rekkefølge fra bevist årsak? |

## Hva som er undersøkt

Jeg kjørte nettleserbygget av `a6a709f` mot mocken i Chromium med Mac-tastebindinger. Jeg prøvde blant annet kontekst og namespace, helsetall, palett, filter og markering, delt diagnose, tidligere og strukturerte logger, Flux, YAML frem til review, env frem til eksportdialogen, dev-settvelger, Activity, databaser frem til tilkoblingsvalget, Home og Tools. Jeg sjekket bredder fra 800 til 1440 px, hovedsakelig 1366 × 768 i mørkt Claude-tema, og gjorde stikkprøver i k9s-temaet. Tallene beskriver konkrete øyeblikk i dynamiske testdata.

Dette er en ekspertgjennomgang med interaksjonstester og kodelesing. Det er ingen måling av tidsbesparelse hos brukere. Tauri, ekte klynger, stor datamengde, nettverksforsinkelser, faktiske skjermlesere, fysisk norsk tastatur og Windows gjenstår. Jeg stoppet før Apply, eksport og databasetilkobling.

### Brukertest før utrulling

La en erfaren bruker og en som ikke kjenner snarveiene løse oppgavene uten instruksjoner. Bruk like datasett og bytt rekkefølge mellom eksisterende flyt og forslag. Mål tid til første riktige resultat og tell feilåpninger og panelbytter. Prioriter riktig objekt og riktig omfang foran tid.

| Oppgave | Mål for neste versjon |
|---|---|
| Forklar «12 failing» og finn en deployment som er nede. | Alle 12 kan spores i samme kontekst. Ingen manuell bytting av ressurstype for å forstå tallet. |
| Finn `shop/orders` med begrenset tilgang og åpne logger. | Eksakt objekt blant de første treffene, korrekt namespace, ingen omvei via hjelpetekst. |
| Finn siste feil før en restart og undersøk neste pod. | Tilbake til samme liste, filter og posisjon med ett steg fra loggutdraget. Ingen ny fast loggstrøm ved ren blading. |
| Gjør klar en lokal eksport med bare én bestemt Secret. | Ingen uvalgte hemmeligheter inkludert. Brukeren kan si hvilke verdier som ville havnet i klartekst, før eksport. |
| Vurder en GitOps-endring i delt visning. | Kontekst, fullt mål og konsekvens kan leses før Apply. Gjenta ved 1024 px og 125 % zoom. |
