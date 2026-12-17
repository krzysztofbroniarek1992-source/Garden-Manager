# GM-011B — punkt 4: kontrolowany odbiorca

Status: wewnętrzne API i testy, PR #29 nadal Draft. Nie ma jeszcze biznesowego połączenia LAN ani kompletnego GUI. Nie aktywować ręcznie na danych produkcyjnych. Ten dokument opisuje API do podłączenia kolejnego etapu; nie jest instrukcją fizycznej synchronizacji.

## Zapis i stany

Data v12 pozostaje w state/current, techniczna wersja IndexedDB pozostaje 2. Dziennik journal-v1, receiver-v1 i checkpointy znajdują się w tej samej bazie/object store sync. Nie powstaje drugi model danych klientów lub kopia zastępująca bazę odbiorcy.

| Stan | Co oznacza |
| --- | --- |
| received | Surowa operacja w trakcie przyjmowania |
| waiting-dependencies | Trwale odebrana operacja czeka na poprzedniki przyczynowe |
| verified | Zweryfikowana przyczynowo; obecna także w journal.log i known; Data nie zmieniono |
| planned | Przeszła symulację i oczekuje na zatwierdzenie |
| waiting-records | Nie zastosowano wersji rekordu lub brak/usunięcie/konflikt rodzica |
| conflict | Wymaga jawnej decyzji albo zastosowania odebranej decyzji |
| blocked | Nieobsługiwany typ, nierozerwalna grupa lub chronione lokalne powiązania |
| applied | Data i znacznik appliedRevision zatwierdzone razem |
| resolved | Wariant świadomie zastąpiony wskazaną operacją decyzji; nie oznacza applied |
| rejected | Wadliwa operacja nie może zostać zastosowana |

Samo istnienie w receipts dowodzi trwałego odbioru, a nie zastosowania. known opisuje wyłącznie sprawdzoną przyczynowość; nie jest zegarem zastosowania. Błędy niepoprawnych prób (np. podszycie applied w sieci lub UUID o innej treści) mają osobny audyt rejections i nie niszczą prawidłowego istniejącego potwierdzenia.

Surowe luki pozostają w inbox. Walidacja opóźnionego błędnego rekordu nie wycofuje poprawnego poprzednika ani innych źródeł. Odrzuconego źródłowego zdarzenia nie zastępujemy poprawioną treścią pod tym samym ID/licznikiem. Taki ciąg wymaga późniejszego jawnego uzgodnienia; zależne operacje pozostają wstrzymane.

## API AtomicRepository

- enableSyncJournal(installation): jawna aktywacja. Bootstrap nowych dzienników zapisuje niezależne rekordy jako osobne operacje w tej samej transakcji aktywacji. Istniejących operacji i źródeł nie przepisuje.
- receiveSyncOperations(operations): przyjmuje wyłącznie oryginalne operacje, nie statusy ani metadane odbiorcy. Zachowuje UUID/origin/sequence/context. Wynik jest zwracany po oncomplete.
- readSyncReceiver(): odczyt lokalnych receipts, konfliktów, planu i trwałych potwierdzeń; nie aktywuje synchronizacji.
- planSyncOperations(): symuluje całe operacje, zapisuje plan i konflikty, zwraca liczniki. Nie zmienia Data.
- applySyncPlan(planId): wymaga nadal aktualnej rewizji Data, inbox i wektora known. Atomowo zapisuje Data, dziennik i wynik. Powtórzenie zatwierdzonego planu zwraca oryginalne CommitReceipt.
- resolveSyncConflict({conflictId, token, choice}): świadoma decyzja lokalna. choice to local, remote z operationId albo custom z pełną wartością JSON. Token i aktualne głowy muszą się zgadzać.

Kod przyszłego UI powinien po planowaniu wyświetlić również blocked, dependencies i conflicts. Brak bezpiecznych operacji daje plan=null. Nie wolno prezentować tego jako pełnego sukcesu. Zatwierdzenie wyniku na jednym urządzeniu nie oznacza rozproszonej transakcji ani synchronizacji komputera pozostającego offline.

API nie zostało dodane do IPC, Capacitor ani GM-011A. Przyszły transport musi uwierzytelnić partnera, uzgodnić funkcjonalność biznesową/model, sprawdzić kodek pakietu i powiązać tożsamość repliki. Nie należy wystawiać tych metod jako dowolnego RPC. Prefiksy spoza jawnej listy jednostek v12 (w szczególności photos, timer i tożsamości/klucze) oraz payloady zawierające zabronione referencje zdjęć są odrzucane przed zapisem do dziennika/inbox, aby nie mogły być przekazywane dalej.

## Granice obsługiwanych danych

- Klienci: pełne rekordy, automatyczne scalanie rozłącznych pól z dowodem przyczynowym; kolizja ID niezależnych utworzeń nie jest dopasowaniem nazw.
- Ogrody/strefy: jedna jednostka ogrodu. Rodzic musi być udowodniony w kontekście źródła i obecny bez konfliktu; samo istnienie takiego samego ID na odbiorcy nie wystarcza.
- Katalog: ścisły kształt danych, pełna walidacja kwot/jednostek. Usunięcie materiału użytego w historii jest blokowane.
- Niezależne notatki i sprawy: brak powiązań klient/ogród/strefa/zlecenie; zachowane źródłowe metadane i tombstones. Powiązane notatki/sprawy są na razie blocked.
- Lokalne photoId/photoName notatki są zachowane przy aktualizacji; przychodzące referencje zdjęć są odrzucane. Pliki ani metadane zdjęć nie są przesyłane.

Istniejące reguły GardenStore są sprawdzane na odłączonej próbie. Jeżeli usunięcie lub zmiana ogrodu wymagałaby odpinania lokalnych zdjęć, historii, checklist albo notatek poza zatwierdzoną grupą, operacja pozostaje zablokowana. Wynik każdej jednostki przechodzi validateData. Nie zapisujemy wygenerowanych przez próbę timestampów lub rekoncyliacji.

Wizyta, czas, płatności, rozliczenie, raporty/numery, wydatki/CSV, zakupy, planowanie, checklisty, dostępność i ustawienia pozostają blocked. Również API decyzji odrzuca te typy. Jedna operacja mieszana jest blokowana w całości. Późniejsza edycja obsługiwanego fragmentu nie może obejść niezastosowanego poprzednika.

## Konflikty i decyzje

StoredConflict zachowuje klucz/typ rekordu, głowy i identyfikatory operacji, udowodnioną wspólną bazę lub baseAvailable=false, kanoniczny wariant lokalny, warianty głów oraz pola i przyczynę. Status open/resolved/superseded i resolvedBy pozostają po restarcie.

Wybór remote/local dla konfliktu pól klienta zachowuje pozostałe bezkonfliktowe pola. Decyzja tworzy nową lokalną operację przyczynową; odbiór i stosowanie oryginalnej operacji z innego urządzenia tego nie robi. Notatka i jej tombstone są rozstrzygane razem. Jeżeli decyzja rozdzielałaby starszą operację wielorekordową, API odmawia zapisu zamiast częściowo ją zastosować. Pełny kreator uzgadniania takich grup pozostaje dalszą pracą.

## Awaria, restart i kopie

Przed pierwszym zastosowaniem zachowujemy before-first-receive-apply, przed kolejnymi before-last-receive-apply. Checkpoint, Data, journal i receiver zapisują się w jednej transakcji. Quota, błąd magazynu, abort lub niespójność nie mogą pozostawić znacznika applied bez Data. localStorage jest aktualizowane dopiero po zatwierdzeniu i pozostaje kopią zgodności.

Po utracie odpowiedzi można wywołać ponownie applySyncPlan z tym samym ID. Trwałe CommitReceipt uniemożliwia ponowne naliczenie. Nie jest to automatyczna synchronizacja ani wznowienie połączenia LAN.

JSON/ZIP pozostają zgodne z v12 i nie przenoszą kluczy, zaufania ani lokalnego inbox. Import zachowuje wcześniejszy dziennik i ustawia restore-review; API odbioru, planu i zastosowania jest wstrzymane. Pełny kreator przywracania wspólnej historii i przenośne archiwum synchronizacji są nadal wymagane przed pełnym odbiorem GM-011B.

Nie wdrożono kompakcji. Łączny limit journal+receiver wynosi 64 MiB; do 20000 operacji. Przekroczenie cofa zapis, nie usuwa tombstones ani odebranych dowodów. Ograniczany audyt 128 niepoprawnych prób nie jest historią zaakceptowanych operacji.

## Testy i kolejny punkt

receiver.test.ts sprawdza oddzielne instancje fake-indexeddb. sync-receiver.spec.ts korzysta z trzech oddzielnych rzeczywistych baz A/B/C w Chromium, lokalnych syntetycznych danych, WebCrypto i kodeka oraz ponownego uruchomienia procesu przeglądarki. Dla JPEG B ma osobny magazyn plików. To nie jest test trzech natywnych urządzeń ani LAN.

Przed natywną integracją pozostają polityki obsługi finansów/CSV/zakupów i czasu, numeracji raportów offline, pełne grupy zależności i onboardingu, kreator restore, retencja/archiwum oraz negocjacja/wiązanie tożsamości i trwałe potwierdzenia przez GM-011A. GUI planu i konfliktów jest osobnym podłączeniem do powyższego API. Nie rozpoczynamy GM-011C.


## Uzupełnienie 5a — rzeczywiście dopuszczone finanse

Aktualizuje wcześniejszą listę blocked w opisie punktu 4. units.ts rozdziela adapter podstawowy i finance.ts; wspólna operacja nadal jest niepodzielna.

| Jednostka | Dozwolone w 5a | Nadal blokowane |
| --- | --- | --- |
| Kategorie wydatków | Utworzenie/edycja/archiwizacja z walidacją | Fizyczne usunięcie |
| Wydatki | Ręczne outgoing, pełna historia i przyczynowy poprzednik | CSV, utrata historii, usunięcie, automatyczne decyzje |
| Zakupy | Bez jobId, statusy, archiwum, soft-delete, trwały link expenseId | Zlecenia, zmiana istniejącego linku, odtworzenie soft-delete |
| Wizyta/płatności | Dopisanie nowych payment.id do istniejącej niezmienionej zatwierdzonej wizyty | Edycja/usunięcie wpłat, zmiana job/czasu/rozliczenia/raportu, aktywny stoper tej wizyty |
| Profile/reguły/importy | Wyłącznie potwierdzenie identycznego istniejącego rekordu bez zmiany Data | Każdy nowy/zmieniony rekord |
| Raporty i pozostałe jednostki | Bez zmian w tym podpunkcie | Jak w punkcie 4 |

Rodzic finansowy musi istnieć w kontekście źródła, być zastosowany i nie mieć konfliktu. Identical-no-op nie zmienia kanonicznego rekordu i nie uznaje automatycznie wspólnej historii danych. Niezaobserwowany niezależny korzeń nadal blokuje późniejszą edycję. Onboarding i rozstrzygnięcia całych finansowych grup pozostają wymagane.

Nowe finance.test.ts dodają testy trzech osobnych trwałych magazynów, integer totals, historii, powiązań zakup/wydatek, append-only płatności, blokad i quota. Dodatkowy sync-receiver.spec.ts obejmuje trzy rzeczywiste bazy Chromium i reload. Wyniki oraz HEAD są w PROGRESS i PR; to nadal nie jest biznesowy test natywnego LAN.


## Uzupełnienie 5b — CSV

Aktualny kontrakt: [GM011B_CSV.md](GM011B_CSV.md). Profile/mapowania i reguły mogą być stosowane przyczynowo, z kontrolą rodziców. Nowy import i jego nowe CSV expenses muszą stanowić jedną operację; mutual references i audit są sprawdzane na pełnym kandydacie. Osobne źródłowe UUID nigdy nie stają się nowymi operacjami telefonu.

Ryzyko innej przestrzeni profilu, powtórnej identity lub niejednoznacznego źródła daje trwałe blocked, bez naliczenia kosztu. Profile nie są utożsamiane po nazwie, transakcje po samym match. Wspólna historia i zatwierdzanie tożsamości rachunków nie są zgadywane.

Zmiany kategorii i approved/excluded zachowują cały audyt; równoległe finanse/profile/reguły pozostają trwałymi konfliktami, bez ogólnego API wyboru wariantu. FINANCE_INVALID pozwala odizolować dawny opaque rekord bez zatrzymywania niezależnych poprawnych planów. Nowe błędne wejście jest nadal rejected przed known.

Nowe aktywacje używają źródłowych grup bootstrap CSV. Dawne rozdzielone seedy wymagają onboardingu, a nie przepisywania historii. Applied/receipts/checkpointy i rollback nadal używają tej samej transakcji v2; brak zmian Data v12, JSON/ZIP i zdjęć.


## Uzupełnienie 5c1 — wizyty i audyt czasu

Obowiązuje [GM011B_VISITS.md](GM011B_VISITS.md). Pełna jednostka visits zachowuje job, payments, reportIdentities i źródłową atomowość. Nowe/porządkowane wizyty i historia czasu mają kontrolowany adapter bez wykonywania komend stopera. Wcześniejsze zatwierdzenia i wpłaty są niezmienne; rozbieżności wymagają trwałej blokady lub konfliktu. Równoległe całe wizyty nie są scalane polami. Lokalne reports/photos/Timer pozostają chronione. Raporty i offline numeracja oraz zachowujące historię decyzje pozostają 5c2. Odbiór/known nadal nie oznacza applied; API nie zostało udostępnione przez natywny LAN.


## Uzupełnienie 5c2a — kolizje dokumentów

Receiver zachowuje osobne reportConflicts i identityAlerts. Dowody wynikają z niezmiennych operacji, nie z równości numeru lub pola applied otrzymanego z sieci. Konflikt przestrzeni, numeru/wersji lub report.id wstrzymuje właściwe operacje przed materializacją; niezależne dane nadal mogą przechodzić. Przestrzeń wymaga pierwotnej deklaracji i źródłowej operacji wystawienia. Odtworzenie biznesowego ZIP nie nadaje praw właściciela. To jeszcze nie adapter pełnych reports i nie API decyzji finansowych — szczegóły oraz granice 5c2b/c w [GM011B_REPORTS.md](GM011B_REPORTS.md).

## Uzupełnienie 5c2b/c — dokumenty, własne gałęzie i decyzje

Aktualne adaptery raportów oraz source-only availability opisuje GM011B_REPORTS.md;
wcześniejsze sekcje 4/5a są historią checkpointów, nie aktualną listą obsługi.
resolveSyncConflict nadal nie daje ogólnego prawa zastępowania finansów.
resolveFinancialSyncConflict odtwarza ściśle ograniczoną świadomą intencję z pełnych
źródeł i audytów w tej samej transakcji co Data. Szczegóły: GM011B_RESOLUTIONS.md.

localTimeBranches to oryginalne techniczne operacje z efektywnym zapisem visits.
Receiver sprawdza UUID rzeczywistego zdarzenia, własność i łańcuch rodzica,
automat pomiaru oraz domenę. Nie przyjmuje z sieci statusu applied.
Sama znajomość obcej alternatywy nie uniemożliwia lokalnego STOP własnej gałęzi.
Dowód zamknięcia nadal nie stanowi decyzji rozstrzygnięcia i nie zmienia lokalnego
Timer na innym urządzeniu. Konflikt i receipt.appliedRevision pozostają odrębne.

Starsza decyzja oczekująca na nowszą jawną decyzję nie jest przejściowo stosowana.
Nigdy niezastosowane alternatywy mogą uzyskać resolved z resolvedBy, nie applied.
Dwie równoległe decyzje pozostają konfliktem do świadomego uzgodnienia z dowodem
starszej spójnej bazy. Nieaktualne tokeny, brak rodzica, otwarty lokalny pomiar,
nierozdzielna grupa i nieuzgodniony rachunek nadal bezpiecznie wstrzymują zapis.

## Decyzja całej grupy

Wstępna walidacja odbioru odtwarza zakres i sprawdza dowód. Podczas planowania
odbiorca kontroluje zgodność materializacji, rodziców i całego wyniku. Nie
potwierdza applied samej wiadomości. Wykrycie równoległej decyzji blokuje nową
materializację. Dopiero commitReceived nadaje applied zatwierdzonej decyzji,
a nieprzyjętym źródłowym operacjom całej grupy nadaje resolved. Obowiązuje
dotychczasowe ponowienie tego samego planId oraz CAS rewizji i wiedzy.

## Odbiór historii wymagającej onboardingu

Oddzielna więź tożsamości wymaga jawnego dowodu przyczynowego, z zachowaniem
źródłowych UUID i niezależnego audytu. Sama równoważność snapshotów może spełnić
warunek odczytu istniejącego rodzica. Nie jest zgodą na mutację obu korzeni.
Dane finansowe, konta CSV i stare dowody wymagające szerszej grupy nadal mogą
pozostawać znane bez statusu applied. Niepowiązane operacje stosuje się według
dotychczasowego planu. Przywracanie danych do wspólnej historii pozostaje
w restore-review do czasu osobnego mechanizmu onboardingu.

## Odtworzenie niepełnej historycznej decyzji

Historyczny podgląd otrzymuje UUID oryginalnej decyzji finansowej. Odbiorca
weryfikuje ten dowód w jego własnym kontekście i rekonstruuje pierwotną grupę.
Bieżący widok pojedynczego rekordu może być spójny. Nowe rozstrzygnięcie ma
rzeczywisty historyczny front, jawne dyspozycje i pełny aktualny wektor.
Kolejna operacja nie zmienia wcześniejszych dowodów ani statusu applied.
Wcześniej niezastosowane źródła mogą dostać wyłącznie resolved z nowym UUID.

### Dowód v3

Przy zgodnym recordView osobny front równoległych decyzji ustala potrzebę
świadomego uzgodnienia. Powtórzenie istniejącego UUID nie tworzy drugiego
dowodu. Odbiorca sprawdza zamknięcie grupy i wynik retain, zachowując
historię przed i po decyzji. Przy odzyskaniu historii wariant rozbieżny
wymaga jawnej dyspozycji. Dla zgodnego wyniku wizyta ma ścieżkę od
zweryfikowanej decyzji lub stabilnej bazy do dokładnej wartości.
Odbiorca nie cofa już zastosowanego prefiksu. Receipts zachowują
rzeczywisty applied, a niezastosowane źródła dostają resolved dopiero
razem z zatwierdzeniem pełnego wyniku.
