# GM-011B — świadome decyzje finansowe i czasowe (5c2c)

Bieżący kod obejmuje własne PAUSE/RESUME/STOP przy znanej obcej alternatywie,
osobną decyzję po zamknięciu pomiarów oraz kolejne świadome uzgodnienie równoległych
decyzji z udowodnionym starszym przodkiem. Obie historie i UUID pozostają w audycie.
Onboarding niezależnych korzeni, całych starych grup i tożsamości rachunków nadal
jest poza zakresem gotowego adaptera. Pełne 5c2c pozostaje do niezależnej akceptacji;
wyniki końcowego HEAD są w checks i opisie PR #29. Poniżej zachowano historię
checkpointów oraz aktualne reguły i blokady.

## Granica bezpieczeństwa

To dokumentacja mechanizmu technicznego, nie instrukcja fizycznej synchronizacji.
PR #29 pozostaje Draft. Nie włączono biznesowego LAN, GUI ani synchronizacji zdjęć.

### 5c2c-A — model dowodów

Dodano oddzielny model FinancialDecisionRequest / FinancialEvidence. Propozycja
wskazuje pełny token aktualnych głów przyczynowych, ich oryginalne UUID, źródła,
liczniki, konteksty, before/after i udowodnioną wspólną bazę (albo jawny jej brak).
Jawna intencja opisuje wizytę lub wydatek; żądanie nie przyjmuje dowolnego docelowego
JSON ani poleceń start/stop. Wymagane są stabilne UUID decyzji oraz uzasadnienie.

Dowód należy do nowej operacji resolution o tym samym UUID, obejmującej dokładnie
rekord biznesowy i niezmienny rekord financialDecisions. Dowód musi odpowiadać
źródłom w kontekście tej operacji, a nie bieżącemu zegarowi lub nazwie urządzenia.
Weryfikacja modelu nie jest upoważnieniem do zapisu Data: wymagane są dodatkowo
kontrolowany adapter domenowy, walidacja zależności i atomowy zapis odbiorcy.

Obie alternatywne historie pozostają w dzienniku źródłowych operacji i jawnych
wariantach dowodu. Model nie wymaga zmiany biznesowego v12 ani IndexedDB v2.
Nie ma retencji usuwającej oryginały; po osiągnięciu dotychczasowych limitów zapis
zatrzymuje się bez utraty historii. Zwykły JSON/ZIP v12 nie jest pełną kopią tego
audytu. Restore-review nadal wymaga późniejszego uzgodnienia historii.

## Historyczny checkpoint A (przed integracją API)

Checkpoint A dodaje wyłącznie ścisły model i testy dowodów. Nie odblokowuje jeszcze
stosowania finansowych decyzji, nie dodaje ich do białej listy sieciowej i nie
zmienia generic resolveSyncConflict. Jego blokada finansów pozostaje obowiązująca.

Następny checkpoint B: deterministyczne odtworzenie wyniku z intencji, ochrona
stopera/otwartego audytu, kontrolowane lokalne API, walidacja otrzymanej decyzji,
atomowy zapis Data + journal + receiver i status resolved dla niezastosowanych
alternatyw. Dopiero po tym można uznać decyzje za stosowalne.


## 5c2c-B/C — bazowy kontrolowany adapter

Dodano resolveFinancialSyncConflict jako lokalne API AtomicRepository. Decyzja
musi zawierać aktualne conflictId/token, UUID, uzasadnienie i ograniczoną intencję.
Nie ma nowego IPC ani polecenia sieciowego. Ogólne resolveSyncConflict nadal odmawia
finansów. Pełny dowód financialDecisions jest częścią tej samej niepodzielnej
operacji resolution co wynik wizyty/wydatku; nie jest osobnym zapisem Data.

Wizyta: wybór źródłowego zatwierdzenia albo jawnej kwoty robocizny w groszach;
wybór źródłowej historii czasu albo nowa korekta corrected z UUID decyzji;
jawne keep/correct/cancel dla KAŻDEGO oryginalnego payment.id. Różne ID tej samej
kwoty pozostają różnymi wpłatami. Nie są tworzone nowe ID wpłat. Domena sprawdza
nadpłaty, rodziców, dostępność i integralność. Nie przelicza się zatwierdzeń z
aktualnej stawki. Reports i reportIdentities muszą pozostać niezmienione.

Job.timeHistory przedstawia świadomie wybraną spójną gałąź, z nową corrected tylko
gdy żądano wyniku w sekundach. Inkompatybilnych 7200/9000 nie skleja się w fikcyjny
ciąg ani nie sumuje. Pełne obie gałęzie, pierwotne ID zdarzeń, before/after i
wcześniejsze operacje pozostają w niezmiennym dzienniku i źródłach dowodu decyzji.
Anulowana wpłata znika z bieżącej projekcji salda v12, ale NIE z tego audytu.

Wydatek: jawna kwota/kategoria/status i dopisana pozycja historii na świadomie
wybranej gałęzi. Obie źródłowe historie pozostają w dowodzie. Tożsamość, kierunek,
source/origin i inne dane źródłowe muszą być identyczne. CSV o tej samej udowodnionej
tożsamości przechodzi istniejącą walidację profilu/importu/wiersza; niezależnych
profili i niejednoznacznych transakcji nie można połączyć tym API. Nie zmieniono
transactionId, statementKey, identity, match, importId, line ani occurrence.

### Historyczne blokady bazowego checkpointu

Nie rozstrzyga się usunięć, niezależnych korzeni, różnych danych niefinansowych,
różnych tożsamości raportów, wizyt powiązanych z harmonogramem ani starszych
wielorekordowych grup biznesowych. Nie rozstrzyga się otwartego źródłowego audytu
ani wizyty objętej lokalnym Timerem. Inne rekordy mogą być nadal stosowane.
Równoległe decyzje pozostają trwałym konfliktem; brak wspólnej spójnej bazy
wstrzymuje kolejne rozstrzygnięcie zamiast wymyślania nowej historii.

### Trwałość

Wszystkie zmiany Data, journal, receiver, audyt, status konfliktu i checkpointy
przechodzą istniejące syncTransition. Dopiero IDB oncomplete zwraca wynik.
Niezastosowane alternatywy otrzymują resolved, nie applied; już rzeczywiście
zastosowane zachowują applied. Identyczny retry UUID i treści zwraca pierwotny
wynik bez nowej operacji. Ta sama tożsamość z inną treścią jest odrzucana.
Nowy odbiorca ponownie odtwarza wynik z intencji i źródeł, weryfikuje pełny kontekst
przyczynowy i waliduje domenę. Sam odbiór nadal nie oznacza zastosowania.

Pierwsza wersja wymagała dalszych testów Chromium. Aktualna implementacja i jej
granice są opisane poniżej. Nie jest to gotowa synchronizacja natywna.


## Historyczna granica c029b6b4 — aktywny pomiar (usunięta nową gałęzią)

Poniższy opis dotyczy historycznego checkpointu c029b6b4, przed localTimeBranches.
Aktualną semantykę i wyniki opisują końcowe sekcje tego dokumentu.
Test nowego API wykazał wówczas przypadek: jeżeli alternatywa wizyty
jest już known podczas lokalnego aktywnego Timer, zwykłe captureJournal nie może
dopisać STOP do sprzecznego visits. Nie wolno udawać, że sam STOP rozstrzyga obcą
historię. Obecny kod odmawia obu niebezpiecznych zapisów (decyzji i STOP), zachowując
Timer, Data i oba audyty. Dotyczy to samej spornej wizyty, nie innych decyzji.

To nie jest ukończona obsługa scenariusza „zamknij pomiar, potem rozstrzygnij”.
Wymaga osobnego bezpiecznego modelu zamykania lokalnej gałęzi pomiaru przy known,
ale niezastosowanej alternatywie (bez fikcyjnego resolution lub utraty audytu).
Nie wprowadzono doraźnego manipulowania wektorami ani cofania known. Dodano test
utrzymania danych i jawnego fail-closed; nie uznano tego za zaliczenie pełnego
kryterium aktywnego stopera. Ten przypadek blokuje zamknięcie całego 5c2c i odbiór.

Także ponowne uzgodnienie dwóch równoległych decyzji bez spójnej wspólnej bazy,
pełne uzgodnienie jednostek CSV i historycznych grup wielorekordowych pozostają
otwarte. Bieżący checkpoint jest bezpieczną, ograniczoną implementacją, nie
deklaracją ukończenia 5c2c. PR musi pozostać Draft.


### Sprawdzanie wariantów nigdy wcześniej niezastosowanych

Sam poprawny kształt v12 nie wystarcza. Przed decyzją adapter ponownie sprawdza
źródłowe przejście historii czasu (w tym pierwszy beforeSeconds), pierwsze
zatwierdzenie i końcową zgodność historii wydatku z jego bieżącą wartością.
Rama niefinansowa musi być zgodna także ze wspólną bazą. Jawny wybór nie może
stać się sposobem zatwierdzenia wadliwego źródła.


Daty nie wybierają zwycięzcy. Dla wydatku updatedAt i wpis końcowy są ograniczone
od dołu wyłącznie przez istniejące createdAt, aby zachować invariant v12 przy
źle ustawionym lokalnym zegarze. Faktyczne lokalne at decyzji pozostaje w dowodzie;
nie określa kolejności przyczynowej ani poprawnej kwoty. Odtworzenie na odbiorcy
jest deterministyczne również przy różnych zegarach.


## Kontynuacja STOP — projekt gałęzi pomiaru

Operacja localTimeBranches jest audytem faktycznego lokalnego pause/resume/stop
i wskazuje konkretny parentId własnej wersji visits. UUID operacji jest oryginalnym
UUID zdarzenia z auditTimeChanges. Dowód wiąże before/after, Timer przed/po oraz
dokładny przyrost sekund z istniejącym silnikiem. Nie zawiera polecenia wykonania
stopera na odbiorcy. Nie zmienia Data v12 ani technicznego schematu IndexedDB v2.

Pełny wektor operacji nadal zawiera wszystkie known. Oddzielna projekcja wersji
rekordu przedłuża wyłącznie wskazanego rodzica, więc sama wiedza o obcej wersji nie
jest jej zastąpieniem. Zapisane operacje, ich UUID i wektory pozostają niezmienne.
Dopiero późniejsza jawna operacja resolution może zamknąć obie alternatywy.
Model nie używa LWW ani cofania known.

Pierwszy checkpoint dodaje model i testy przyczynowości. Automatyczne tworzenie
dowodu podczas komendy stopera i kontrolowane stosowanie odbiorcy są kolejnym
krokiem; sam ten checkpoint jeszcze nie odblokowuje STOP aplikacji.


## Integracja lokalnego pomiaru (kolejny checkpoint)

captureJournal tworzy localTimeBranches tylko dla rzeczywistego, audytowanego
własnego PAUSE/RESUME/STOP przy konflikcie (albo kontynuacji takiej gałęzi).
Pełny Timer jest jedynie dowodem zakończonego przejścia, nigdy poleceniem na
odbiorcy. Naliczenie sprawdzane jest dokładnie według istniejącego silnika.
UUID operacji jest UUID prawdziwego zdarzenia, nie dodatkowym START/STOP.
Data oraz journal zapisują się w tej samej transakcji; odpowiedź po oncomplete.

Wspólna baza konfliktu korzysta z przecięcia przodków wersji visits. Wektor
wiadomości STOP nadal obejmuje wszystkie known, lecz nie oznacza zastąpienia
obcego pomiaru. Przekazywane operacje i ich konteksty nie są przepisywane.
Odbiorca nie uznaje samego odebrania za applied.

Osobna decyzja po zamknięciu może wybrać gałąź lub nową korektę. Różnica
planned/in-progress jest dopuszczona wyłącznie przy udowodnionej gałęzi STOP i
oryginalnym START; wybór bazowej historii określa ten status. Nie kończy wizyty
i nie zmienia zatwierdzonego rozliczenia. Obcy otwarty pomiar musi najpierw
dostarczyć własne zakończenie. Sam STOP nigdy nie rozwiązuje konfliktu.


### Równoległe świadome decyzje

Gdy dwie decyzje rozstrzygają tę samą udowodnioną historię równolegle, pozostają
konfliktem. Kolejna jawna decyzja może wskazać wynik dopiero po odtworzeniu i
zweryfikowaniu obu poprzednich decyzji, ich pełnych źródeł i starszej spójnej
wspólnej bazy. Nie traktujemy wspólnego nierozstrzygniętego frontu jak wartości
biznesowej. Jeżeli nie ma starszego udowodnionego przodka, nadal ANCESTRY/blocked.
Pierwotne decyzje i audyty pozostają w logu; alternatywy nigdy niezastosowane
otrzymują resolved, nie applied. Głębokość rekonstrukcji ograniczono do 64,
z bezpieczną odmową wymagającą przyszłego archiwum, bez kasowania historii.

Starsza wielorekordowa operacja obejmująca dodatkowy rekord pozostaje
nierozdzielna. STOP własnej gałęzi można zapisać lokalnie, ale decyzja na odbiorcy
nie zastosuje fragmentu grupy bez dodatkowego uzgodnienia wszystkich rekordów.
Profile/rachunki CSV bez potwierdzonej tożsamości również nadal wymagają onboardingu.


### Odmowa zapisu i ponowienie

Quota/abort wycofuje Data i dowód gałęzi razem; UI nie otrzymuje sukcesu.
Timer zachowuje stan sprzed komendy. Po zapewnieniu miejsca należy odczytać stan
i ponowić STOP; istniejący silnik liczy do chwili skutecznego ponowienia.
Jeżeli fizyczne zakończenie pracy było wcześniejsze, jawna korekta zachowuje
oryginały i uzasadnienie. Nie twierdzimy, że odrzucony STOP istnieje w pamięci trwałej.
Po utracie odpowiedzi udany STOP rozpoznaje się po zapisanym zdarzeniu/gałęzi;
powtórzenie nie dodaje sekund ani zdarzeń, a stary CAS odmawia nadpisania.

### Nadal jawnie zablokowane

Niepodzielne stare grupy z innymi rekordami wymagają dodatkowego planu i świadomej
decyzji dla całej grupy; nie stosujemy ich części. Niezależne korzenie same-ID
wymagają onboardingu historii. Profile bankowe bez potwierdzenia tożsamości rachunku
i niejednoznaczne transakcje CSV pozostają blocked/conflict. Restore-review, brak
pełnego przenośnego archiwum audytu i limit historii pozostają granicami GM-011B.
Test jawnej odmowy nie jest deklaracją ukończonego onboardingu lub scalenia grup.

### Atomowość mieszanych komend

Dowód własnego zamknięcia wymaga dokładnie jednej zmiany visits i rzeczywistego
przejścia własnego Timer. STOP połączony z utworzeniem innego rekordu nie może
obejść konfliktu przez wydzielenie fragmentu komendy. Pełny rollback zachowuje
Timer, Data, journal i receiver; samodzielny ponowiony STOP jest oddzielną komendą.

### Model uzgodnienia niepodzielnych grup

Plan obejmuje sporny rekord i przechodnie domknięcie zapisów całych operacji po
granicy dowiedzionej wspólnej bazy. Lista źródeł zawiera całe operacje z UUID,
wektorami oraz before/after. Graf rozróżnia członków przeznaczonych do jawnego
uzgodnienia i stabilnych rodziców, których stan należy sprawdzić. Token wiąże
plan z kluczem konfliktu oraz pełnym wektorem. Odbiorca może odtworzyć ten plan
w kontekście decyzji mimo innej kolejności dostarczenia. Niezależne korzenie
pozostają widoczne jako brak udowodnionej bazy.

### Decyzja całej grupy

previewSyncGroupConflict pokazuje bieżącą materializację, źródła, skutki wyboru
i zakres. resolveSyncGroupConflict wymaga jego tokenu i rewizji wraz z UUID
żądania i uzasadnieniem. Każdy członek wymaga osobnej dyspozycji: potwierdzenia
spójnej wartości, wskazania konkretnego wariantu podstawowego ze wspólną bazą
albo ograniczonej intencji finansowej. Odbiorca odtwarza wszystkie wyniki i
weryfikuje pełną listę operacji. Po powodzeniu Data, dziennik, receiver,
groupCommits, checkpoint i receipts są zapisywane jedną transakcją. Nieuznane
oryginalne operacje grupy otrzymują resolved tylko po zatwierdzeniu całości.

Pierwszy adapter dopuszcza udowodnione konflikty czasu i rozliczeń oraz bezpieczne
rekordy podstawowe. Niepodzielne grupy z usunięciem, zmianą właściciela lub stref,
nieobsługiwanym rekordem finansowym albo zależnościami raportowymi pozostają
zablokowane. Odrębne korzenie wymagają onboardingu. Równoległe decyzje grupowe
nie zastępują się automatycznie.

Stan równoległych decyzji grupowych pozostaje trwałym konfliktem. Każda strona
zachowuje własną zatwierdzoną materializację i oba dowody. Trzecia replika
nie stosuje żadnej niezatwierdzonej wersji jako zwycięzcy. Następny adapter
musi umieć zweryfikować oba dowody i rozstrzygnąć ich pełne zbiory rekordów;
istniejąca rekonstrukcja równoległych decyzji pojedynczego rekordu pozostaje.

### Niezależne historie i granice onboardingu

| Sytuacja | Dzisiejszy wynik | Wymagania dalszej decyzji |
| --- | --- | --- |
| Udowodniona wspólna historia | Grupa odtwarza intencje i porównuje cały wynik | Zgodne źródła, pełna grupa i walidacja całej jednostki |
| Dwa niezależne utworzenia tego samego ID | Blokada zapisującego członka, także przy identycznej migawce | Wykazać wspólną tożsamość z niezależnego źródła albo nadać rozłączne tożsamości w planie wszystkich referencji |
| Różne ID i podobne dane | Zachowanie obu źródłowych obiektów | Opcjonalne powiązanie wymaga oddzielnej świadomej decyzji |
| Usunięcie kontra edycja w grupie | Blokada całej grupy, zachowany tombstone i edycja | Uzgodnić usunięcie lub jawne przywrócenie wraz z wszystkimi zależnościami |
| Niezależne zatwierdzenia lub pomiary bez wspólnego korzenia | Blokada, zachowane obie historie | Ustalić tożsamość wizyty, własne zamknięcia pomiarów, dyspozycje wszystkich wpłat i wynik zatwierdzenia |
| Kolizja wydanych raportów | Trwała blokada dokumentów | Zachować oba wydane dowody i uzgodnić tożsamości dokumentów bez renumeracji |
| Dwie równoległe decyzje całych grup | Konflikt i zachowane dowody | Odtworzyć obie decyzje, domknąć sumę ich grup oraz zatwierdzić każdą nową konsekwencję |
| Dawna decyzja jednego rekordu jest już w logu | Odbiorca odmawia częściowego zastosowania | Nowy plan musi jawnie uwzględnić stary dowód, oryginalny kontekst konfliktu i wszystkie jego grupy |

Powiązanie tożsamości powinno stanowić odrębną niezmienną operację techniczną.
Treść zawiera typ obiektu, oryginalne klucze i UUID operacji utworzenia po obu
stronach, ich wektory, zakres powiązań oraz jawną intencję operatora i uzasadnienie.
Wspólny identyfikator uzgodnienia nie zastępuje źródłowych ID. Odbiorca odtwarza
plan referencji z tych operacji i potwierdza pełny zakres w transakcji. Rozbieżne
powiązania pozostają konfliktem technicznym. Dowód tożsamości nie jest pozwoleniem
na przepisanie historii finansowej, zdarzeń czasu lub wydanych dokumentów.

### Powrót po odrzuconym STOP

Całkowita odmowa zapisów nie daje trwałego znacznika chwili próby. Obecna
transakcja przy quota/abort zachowuje Timer i pełne Data sprzed komendy. Udane
ponowienie mierzy do chwili skutecznego zapisu. Można następnie zapisać osobną
świadomą korektę czasu z audytem, jeśli praca fizycznie zakończyła się wcześniej.

Przyszłe ponowienie w tej samej sesji może przechować w pamięci intencję STOP
z chwilą pierwszej próby, UUID, migawką Timer i ostatnim UUID audytu. Taki
token nie jest zapisem trwałym. Ponowienie wymaga potwierdzenia użytkownika
po odczycie stanu, CAS tej samej lokalnej gałęzi i identycznego punktu historii.
Przy restarcie bez zapisanego tokenu, zmianie Timer, zamkniętym pomiarze albo
wymianie bazy nie odtwarza się rzekomego STOP. Ścieżka odzyskania to trwałe
zamknięcie aktualnego pomiaru, a potem jawnie potwierdzona korekta. Jeśli
magazyn znów jest dostępny, potwierdzony token oraz skuteczny STOP muszą
zapisać się razem. Nie ma obejścia quota przez rozdzielenie zapisów.

### Uzgadnianie równoległych decyzji (dowód v2)

Jeżeli wcześniejsze całe decyzje mają rozbieżne wyniki, nowy plan rekonstruuje
każdą w jej własnym kontekście. Zakres domyka wszystkie wcześniej zweryfikowane
źródła, nawet gdy należą do starszej granicy wspólnej historii. Każdy członek
wymaga dyspozycji. Dla członka bez własnej rozbieżności finansowej dopuszcza się
jawne zachowanie dokładnego wyniku już zweryfikowanej decyzji grupowej.

Weryfikator korzysta z pamięci obliczeń tylko w ramach jednego przejścia.
Odrzuca cykle oraz limity 24 zagnieżdżeń, 128 decyzji i łączny rozmiar dowodów
powyżej limitu historii. Jedno wcześniejsze rozstrzygnięcie obejmujące tylko
finansowy fragment, bez bieżącego konfliktu, nadal wymaga punktu B.

### Odzyskanie historycznego fragmentu

previewSyncGroupRecovery oraz resolveSyncGroupConflict z polem recovery
wskazują oryginalny finansowy dowód. Źródło przechodzi pełne odtworzenie i
sprawdzenie, że pierwotny konflikt obejmował niepodzielną grupę. Zakres nowej
decyzji obejmuje późniejsze operacje i wymaga aktualnego tokenu i rewizji.
Wspólny commit zachowuje wcześniejszy wynik wskazany przez retain oraz jego
liniowe późniejsze przejścia wizyty po kontroli zwykłego adaptera domenowego.
Późniejsze nieliniowe lub nieobsługiwane finansowe przejścia pozostają blokadą.

### Edycja kontra usunięcie klienta

Wersja 2 dowodu rozróżnia delete z oryginalnym źródłem usunięcia i restore
z oryginalnym źródłem edycji. Obie możliwości wymagają wspólnego korzenia,
pełnego zakresu decyzji i świadomego wyboru. Causal tombstone pozostaje
w dzienniku także po przywróceniu. Odbiorca sprawdza istniejące powiązania
i wszystkie referencje z oryginalnego kontekstu. Powiązany klient oraz
usuwanie wizyt, ogrodów lub innych członków wymagają dalszego adaptera.

### Obowiązująca macierz akceptacyjna 5c2c

Zakres wewnętrzny odpowiada recenzji 7113817035 i 7116160974 oraz kolejnym
zaakceptowanym punktom PR #29. Historyczne sekcje powyżej opisują stan z tamtych
checkpointów. Wyniki końcowego CI z dokładnym SHA są w opisie PR.

| Kryterium | Status | Moduł | Weryfikacja | Ograniczenia, powód blokady i etap |
| --- | --- | --- | --- | --- |
| Własny PAUSE/RESUME/STOP przy obcej alternatywie | Wdrożone | time-branch-model, visits, AtomicRepository | time-branch-model.test, time-branches.test, sync-time-branches.spec | Obsługa własnego pomiaru. Obcy otwarty pomiar zostaje odrębny. |
| Transakcyjny wynik finansowy i udowodnione źródła | Wdrożone | resolutions, finance, receiver | resolutions.test, sync-resolutions.spec | Zachowuje zatwierdzenia, stałe kwoty, odrębne UUID wpłat, historię czasu i oryginalne alternatywy. |
| Pełna grupa, nakładanie zakresów i rozbieżne późniejsze decyzje | Wdrożone | group-plan, GroupVerifier | group-plan.test, time-branches.test, sync-time-branches.spec | Wymaga pełnego źródłowego zakresu i wspólnej bazy. |
| Dwie i trzy zgodne równoległe decyzje, także z różnymi zakresami | Wdrożone | parallelGroupFront, group-plan v3, GroupVerifier | time-branches.test i Chromium equal group evidence | recordView nadal wskazuje value. UUID, zakresy i dowody pozostają odrębne. retain nie generuje zdarzeń. |
| Zwykła późniejsza edycja i relay A↔B↔C | Wdrożone | causal, receiver, journal | time-branches.test, sync-time-branches.spec | Oryginalny autor, log i kolejność przyczynowa są zachowane. |
| Historyczne applied, zaległe resolved i odzyskanie nieliniowej grupy | Wdrożone w scenariuszach 5c2c | previewSyncGroupRecovery, retainAt, receiver | time-branches.test i Chromium branches group evidence | Obsługuje równoległe korekty przez jawną intencję, późniejszą finansową decyzję i zwykłą kontynuację wizyty, nakładające się grupy i równoległe próby odzyskania. |
| CAS, ponowienie, restart, quota, abort, podmiana dowodu | Wdrożone | AtomicRepository, GroupVerifier, receiver | resolutions.test, time-branches.test, restarty procesu w sync-time-branches.spec | Błąd nie zostawia częściowego Data, dowodu ani receipts. Limity rekonstrukcji dają trwałą bezpieczną odmowę. |
| Wydane dokumenty, numery, PDF, zdjęcia, JPEG i SHA | Ochrona wdrożona | report-documents, report-apply, group-decision | sync-reports.spec, sync-resolutions.spec, sync-time-branches.spec | Docelowa odmowa modyfikacji wydanego dokumentu przez decyzję. Oryginał zachowany. |
| Jawne usunięcie lub przywrócenie niepowiązanego klienta | Wdrożone | group-decision, basic | time-branches.test edit-delete group | Wspólny udowodniony korzeń i brak powiązań. Oryginalny tombstone zostaje w dzienniku. |
| Kaskadowe usunięcie, LWW, deduplikacja płatności po kwocie | Docelowa odmowa | group-decision, basic, resolutions | time-branches.test linked group, resolutions.test | Chroni referencje, dokumenty, finanse i obie historie. Niezależne rekordy można nadal stosować. |
| Niezależny korzeń i niepotwierdzony rachunek CSV | Docelowa odmowa bez dowodu | causal, group-plan, bank-identity | group-plan.test, time-branches.test, dotychczasowe testy bank | Ustalenie tożsamości należy do osobnego zatwierdzonego onboardingu. |
| Zgodna kontynuacja ręcznego wydatku po decyzji | Wdrożone | retainAt, applyFinance | time-branches.test later-decision | Dokładne przejścia istniejącego adaptera. Zmiana pochodzenia pozostaje zablokowana. |
| Późniejsza edycja istniejącego wydatku CSV w odzyskiwanej grupie | Wdrożone w dowodzie v4 | group-plan, retainAt, applyFinance, applyBank | time-branches.test CSV recovery i Chromium csv group evidence | Wymaga tego samego wcześniej zastosowanego importu, zgodnego profilu, wiersza, kategorii i pełnego źródła. Nie odtwarza importów. |
| Restore-review, pełne archiwum audytu, retencja | Późniejsze zadania GM-011B | journal, receiver | dotychczasowe testy restore-review | Dane v12 / IndexedDB v2. Kopia biznesowa nie zawiera całego audytu. |
| Biznesowy LAN / GUI / fizyczny odbiór / synchronizacja zdjęć | Później według zaakceptowanego zakresu | transport GM-011A zachowany | regresja TLS/mTLS i platform | Macierz opisuje wewnętrzny adapter na trwałym IndexedDB, z danymi syntetycznymi. |

### Zweryfikowana kontynuacja CSV w dowodzie v4

Wersja 4 obejmuje późniejszą zwykłą edycję istniejącego wydatku CSV, jeśli
oryginalny import i jego wydatek powstały w tej samej operacji i mają to samo
źródło na odbiorcy. Profil i import są zależnościami tylko do odczytu. Plan
obejmuje wszystkie zapisy późniejszej operacji. Weryfikacja sprawdza źródłowe
before/after, rewizje, wszystkie kategorie jego historii i wiersz importu
za pomocą istniejącego adaptera bankowego. Odbiorca zachowuje zgodny,
zastosowany prefiks i wykonuje jedynie brakujące przejścia. Zapis całej grupy
oraz aktualizacja dziennika i potwierdzeń odbywają się w jednej transakcji.
Odczyt dowodów v1–v3 zachowuje wcześniejszą interpretację.
