# GM-011B — punkt 6, onboarding istniejących baz i rachunków

Plan w GM011B_PROGRESS umieszcza onboarding po adapterach danych i świadomych
decyzjach. Ponieważ dotychczasowe punkty kończą się na 5c2c, ten etap otrzymuje
numer 6. Checkpointy 6A–6E są niezależne od późniejszego restore-review, retencji,
przenośnego archiwum, natywnego transportu i GUI.

## Tożsamości i granica zaufania

- **Instalacja dziennika** to niezmienne źródło operacji. ID i licznik pozostają
  oryginalne także po przekazaniu przez telefon.
- **Urządzenie GM-011A** identyfikuje para UUID urządzenia i odcisk SHA256
  certyfikatu. Adapter przyjmie tę parę od uwierzytelniającego wywołującego.
  Żądanie peer nie potwierdza samodzielnie swojej deklarowanej tożsamości.
- **Zbiór danych** oznacza zaakceptowaną historię onboardingową. Wspólne
  operacje dowodzą wyłącznie określonej wspólnej historii. Trwałe dowody
  zaakceptowania zbioru są częścią następnego checkpointu.
- **Rekord** ma oryginalny klucz i operacje utworzenia. Dwa różne korzenie
  pod tym samym kluczem wymagają decyzji lub bezpiecznej odmowy.
- **Rachunek bankowy** będzie przedmiotem jawnego powiązania profili z
  zachowaniem ich oryginalnych identyfikatorów. **Transakcja CSV** będzie
  weryfikowana oddzielnie. Podobieństwo opisu lub kwoty jest niewystarczające.

## Podgląd 6A

| Przypadek | Klasyfikacja | Konsekwencja |
| --- | --- | --- |
| A. Pusty cel | empty-target | Pustka wymaga braku danych użytkownika, zdjęć, stopera i merytorycznej historii operacji. Dane demo są rekordami. |
| B. Wspólna historia | shared-history | Wspólny UUID i dot muszą wskazywać identyczną oryginalną operację. Podgląd wylicza zgodność osobno dla każdego rekordu. |
| C. Niezależne bazy | independent | Niezależne klucze są oddzielnie widoczne. Identyczny klucz z odrębnymi korzeniami jest konfliktem tożsamości, nawet przy identycznym SHA migawki. |
| D. Biznesowa kopia | business-copy | Przywrócenie oznaczone lokalnie lub jawnie zgłoszone przez operatora. Starsza kopia bez znacznika nie dowodzi wspólnej historii. |
| E. Przywrócenie lub ponowna instalacja | restore-review | Tryb dziennika albo niezgodność znanej instalacji dziennika z prawidłowo uwierzytelnionym urządzeniem. |
| F. Niezgodność | incompatible albo odrzucenie struktury | Niezgodny peer, ponowne użycie tożsamości, podmieniona operacja lub format spoza negocjowanego zakresu. |

Podgląd odczytuje Data, dziennik, receiver i lokalny znacznik przywrócenia w
jednej transakcji readonly. SHA256 z kanonicznego opisu wiąże obie rewizje,
obie oferty, zawartość oryginalnych operacji i potwierdzoną tożsamość peer.
Wyświetla rodzaj obecności rekordu, zgodność migawek i korzenie. Wynik podglądu
nie jest zezwoleniem na zapis. Oferty z zakończonym odczytem są porównywane
w pamięci. Przy zatwierdzeniu trzeba wykonać osobny CAS i sprawdzić wynik
kontrolowanego odbiorcy.

Zdjęcia, aktywny Timer oraz natywne klucze i zaufanie nie są częścią migawki
onboardingu. Data pozostają w formacie v12, a IndexedDB w technicznej wersji
v2. Marker w istniejącym magazynie state zapisuje się przy kolejnej
autorytatywnej operacji restoreSnapshot, również przed włączeniem dziennika.
Nie ma wiarygodnego retroaktywnego wykrycia kopii przywróconych przez starszą
aplikację, która jeszcze nie zapisywała markera.

## Macierz postępu

| Punkt | Stan | Dowód |
| --- | --- | --- |
| 6A. Podgląd i rozpoznawanie źródła | Sprawdzone w jednostkowych i Chromium | onboarding.test.ts, sync-journal.spec.ts, captureSyncOnboarding |
| 6B. Wypełnienie pustej bazy i dołączenie wspólnej historii | Implementacja do kontroli CI | onboarding.test.ts i sync-journal.spec.ts. |
| 6C. Niezależne bazy | Implementacja do kontroli CI | onboarding.test.ts, keep-independent. |
| 6D. Rachunki CSV | Implementacja do kontroli CI | bank.test.ts i sync-journal.spec.ts. |
| 6E. Odbiór techniczny | Weryfikacja CI | Trzy trwałe repliki, restart procesu Chromium i pełna regresja końcowego SHA. |


## Zatwierdzanie 6B

Podgląd zatwierdzalny symuluje zwykły odbiór i apply na odłączonej kopii. Pusty
cel bez aktywowanego dziennika przyjmuje oryginalne operacje. Wcześniejsza
aktywacja tworząca odrębne korzenie ustawień i innych rekordów pozostaje
odrębnym przypadkiem uzgodnienia, bez kasowania dziennika. Fabryczne rekordy
pustego celu mogą potwierdzić dokładnie odpowiadające im fabryczne operacje
źródła. Nie są używane jako dowód wspólnej historii. Każda inna operacja
przechodzi zwykły adapter i jego blokady. Pełny wynik replay pustego celu
musi mieć ten sam zestaw kluczy i SHA256 jednostek przenośnych co źródło.

Ścieżka join-shared wymaga wspólnej historii. Ścieżka keep-independent
opisuje odrębne korzenie i nie stosuje operacji o nieuzgodnionej tożsamości.
Cała sesja pozostaje wstrzymana przy brakującym źródle, nieobsługiwanej
jednostce, nierozwiązanym konflikcie lub przekroczeniu limitu sesji. Zapis
uprawnia wyłącznie do zaakceptowanych UID operacji. Dane nie są podstawiane
z magazynu, ZIP-a ani swobodnego JSON peer.

UUID zatwierdzenia, token podglądu, obie rewizje, intencja i powiązanie
tożsamości są sprawdzane przed zatwierdzeniem. W jednej transakcji zapisywane
są aktualny stan, journal, receiver, dowód oraz punkt odtworzenia sprzed
podglądanego zapisu. Przy powtórzeniu tego samego żądania wraca oryginalny
receipt. Ten sam UUID dla innej treści jest błędem.

Niezmienny dowód zawiera zbiory oryginalnych operacji, odcisk oferty i
tożsamości publiczne obu stron. Id nowego zbioru danych jest id pierwszego
dowodu onboardingu. Kolejne przyjęcia przekazują ten sam id z odwołaniem
do oryginalnego dowodu. Dowód otrzymany od innej repliki nigdy nie zapisuje
lokalnego zaufania ani nie upoważnia do zastosowania danych. Odbiorca sprawdza,
że wymagane źródła istnieją w kontekście i zostały zastosowane albo jawnie
rozstrzygnięte. Lokalna więź z urządzeniem powstaje wyłącznie przy świadomym
zatwierdzeniu z uwierzytelnioną tożsamością.


## Niezależne bazy 6C

Intencja keep-independent zatwierdza pełny sprawdzony plan przyjęcia
niezależnych rekordów o rozłącznych tożsamościach. Zbieżność nazwy klienta
lub daty wizyty nie bierze udziału w planowaniu. Ten sam klucz z odrębnymi
korzeniami lub z tombstone wymaga świadomej decyzji z dodatkowym dowodem,
nawet gdy migawki mają tę samą treść. Do tego czasu cały wskazany plan
pozostaje wstrzymany i źródłowe historie pozostają dostępne. Nie tworzymy
niszczącej decyzji połączenia. Wyłącznie identyczne fabryczne ustawienia,
kategorie, reguły i szablony można potwierdzić bez zmiany ich wartości
oraz bez uznania za udowodnione wspólne pochodzenie. Odmienne wartości i
czasy powstania szablonów są widoczną blokadą. Pakiet zawierający odrębne,
wcześniej przyjęte tożsamości zbiorów wymaga osobnego uzgodnienia.


## Rachunki CSV 6D

Operator potwierdza odrębność rachunków albo zgodność dwóch profili. Podgląd
pokazuje źródło i ostatnią wersję każdego profilu. Decyzja dla dwóch profili
ze wspólnym rachunkiem rozróżnia przypadek z udowodnionymi stabilnymi ID
bankowymi od przypadku bez dowodu ich znaczenia. Oryginalny UUID decyzji
jest przekazywalny między replikami wraz z odwołaniem do obu korzeni i
wersji. Sam dowód otrzymany od innej repliki nie włącza uprawnień bankowych
odbiorcy. Własne zatwierdzenie jest wymagane na danej instalacji.
Sprzeczne dowody oraz zmiany profilu wstrzymują użycie wcześniejszej decyzji.

Istniejąca reguła bankRisk nadal kontroluje zarówno lokalny import, jak
i obce wydatki stosowane przez applyBank. Dla tego samego rachunku wspólne
ID w banku blokuje drugi koszt. Porównanie korzysta z tej samej normalizacji
Unicode i odstępów, której używa zwykły import. Zgodne kwoty przy odrębnych, potwierdzonych
stabilnych ID nie oznaczają duplikatu. Brak ID lub brak dowodu jego stabilności
wstrzymuje rozstrzygnięcie transakcji nawet przy potwierdzonym rachunku.
Dla odrębnych rachunków ID mogą się powtarzać, ale ten sam plik i wiersz
pozostaje blokadą. Żaden przypadek nie przepisuje origin ani oryginalnego
identyfikatora wydatku. Nie są przechowywane surowe numery rachunków.


## Macierz odbioru 6E

| Kryterium | Zakres | Test lub docelowa blokada |
| --- | --- | --- |
| Pusty cel, źródło bez zmian, kolejna replika, zwykła edycja | Pełny replay zatwierdzalnych operacji. Lokalną stawkę źródła odtwarza ścieżka pustego celu bez przeliczenia wizyt. | onboarding.test.ts, real IndexedDB atomically bootstraps |
| Wspólna historia i różne korzenie obok niej | Dokładne oryginalne operacje. Dla pozostałych rekordów nadal wymagane osobne potwierdzenie tożsamości albo zgodny fabryczny preset. | onboarding.test.ts |
| Niezależni klienci i wizyty | Odrębne oryginalne klucze i identyczne presety. | onboarding.test.ts |
| Identyczne migawki, usunięcie kontra niezależna wersja, sprzeczne zbiory | Trwałość źródeł i bezpieczna odmowa połączenia. | onboarding.test.ts |
| Kopia biznesowa, restore-review i niezgodne urządzenie | Rozróżnienie bez odblokowania przywróconej historii. | onboarding.test.ts, real IndexedDB onboarding preview |
| Rachunki i transakcje CSV | Jawna relacja profili, odrębna ochrona identyfikatorów transakcji, relay oryginalnego dowodu. | bank.test.ts i real IndexedDB CSV account evidence |
| CAS, restart, quota, abort, utracony wynik | Checkpoint zachowany dokładnie, ponowienie zwraca oryginalny receipt. | onboarding.test.ts, sync-journal.spec.ts |
| Czas, rozliczenia, wpłaty, raporty i zdjęcia | Chronione istniejącymi adapterami. Stan nieobsługiwanej projekcji wstrzymuje bootstrap w całości. | onboarding.test.ts, sync-reports.spec.ts, sync-resolutions.spec.ts, sync-time-branches.spec.ts |

Wciąż blokowane są starsze seedy zawierające nieobsługiwane jednostki.
Dotyczy to między innymi podglądu bazy z niestandardowymi szablonami,
harmonogramem lub audytem raportów, którego odbiorca nie może zastosować
z oryginalnych operacji. Nie można zastąpić samego rekordu, ani potwierdzić
go jako applied w celu obejścia blokady. Ustawienia stawki mogą być
odtworzone w pustym celu jako część weryfikowanej projekcji. Rozbieżne
stawki istniejących baz nie są wybierane automatycznie.

## Przegląd kompletności Data v12 przed rozszerzeniem

Punkt odniesienia to 9264e6e3. „Brak” oznacza brak pełnej ścieżki do pustego
celu w tamtej wersji. Źródłem operacji są businessRecords i bootstrapGroups.
Klucz jest identyfikatorem rekordu, o ile tabela nie wskazuje innego klucza.
ReportDocuments i dowody techniczne są operacjami spoza Data.

| Data v12 | Projekcja | Adapter w 9264e6e3 i możliwość odtworzenia | Zależności i ograniczenia |
| --- | --- | --- | --- |
| clients | clients | basic, tak | Bez dopasowania po nazwie |
| gardens, zones | gardens wraz ze strefami | basic, tak | Oryginalny klient |
| materialCatalog | materialCatalog | basic, tak | Jednostki i ceny katalogowe |
| jobs, materiały, czynności, visitDetails, timeHistory, settlement | visits | visits, częściowo | Ogród, materiały, strefy. Brak cyklu z taskOccurrences |
| payments | visits.payments | visits, tak dla obsługiwanej wizyty | Oryginalne ID, kwoty i audyt tej wizyty |
| jobs[].reports bez zasobów | reports i visits.reportIdentities | report-apply, częściowo | Wymagane oryginalne dowody prepareSyncReports, pełna rodzina, licznik |
| jobs[].reports ze zdjęciami lub logo | Tylko nagłówek i dowód dostępności | source-only, brak lokalnego PDF | Zależność od plików do GM-011C |
| reportSequence | counters/reportSequence | Tylko fabryczne zero lub grupa dokumentu | Brak osobnego starszego znacznika. Obca przestrzeń nie daje uprawnień |
| settings.hourlyRate | settings/business | onboarding-factory, tak | Wyłącznie pusty cel lub zgodna wartość fabryczna |
| expenseCategories, expenseRules | Odrębne rekordy | finance i bank, częściowo | Rozbieżne presety i wymaganie czynnej kategorii |
| expenseProfiles | expenseProfiles | bank, tak | Profil nie potwierdza rachunku |
| expenseImports, expenses CSV | Audyt z oryginalnymi wydatkami | bank, tak dla spójnej grupy | Profil, kategorie, kolejność importów, lokalne potwierdzenie relacji rachunków |
| expenses ręczne | expenses | finance, tak | Kategorie, historia kwot i decyzji |
| shoppingItems | shoppingItems | finance, tak | Wizyta i wydatek jeśli przypisane |
| workTemplates | workTemplates | Tylko domyślne | Brak adaptera własnych szablonów i zmienionych wzorców |
| checklists, checklistTombstones | Oddzielne, klucz usunięcia rodzaj/ID | Brak | Plan, wizyta, ogród, strefa, kopia nazwy i wersji wzorca. Bez zdjęć |
| taskSchedules wraz z care | taskSchedules | Brak | Klient, ogród, wzorzec, cykle pielęgnacyjne |
| taskOccurrences | taskOccurrences | Brak | Oryginalny termin, harmonogram, wizyta, historia wykonania |
| availability | availability według daty | Brak | Historyczna blokada dnia nie anuluje zapisanej wizyty |
| notes, todos, deskTombstones | Odrębne, usunięcia według rodzaju i ID | basic, częściowo | Brak wpisów powiązanych. Lokalne photoId i photoName wyzerowane |
| timer | Wykluczony | Lokalny | U odbiorcy nie powstaje aktywny pomiar |
| photos, photoRestoreId, pliki i miniatury | Wykluczone | Lokalne | GM-011C, bez tworzenia metadanych zastępczych |
| Klucze, certyfikaty, zaufanie i prywatna rezerwacja numerów | Poza Data | Lokalne | Nowa instalacja pozostaje osobną tożsamością |

W dzienniku aktywacji porządek kluczy nie gwarantuje obecności wszystkich
rodziców przed dziećmi. Wizyta i wystąpienie mają wzajemne odwołania, a seria
pielęgnacyjna wymaga kompletu cykli. Trzeba zweryfikować cały wynik na
odłączonym stanie i w transakcji. Sam zgodny skrót oferty nie zastępuje
walidacji domenowej ani oryginalnych operacji.
