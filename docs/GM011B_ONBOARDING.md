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
  operacje dowodzą wyłącznie określonej wspólnej historii. Oryginalny dowód
  przyjęcia wyznacza ID zbioru i jest przekazywany przez dziennik.
- **Rekord** ma oryginalny klucz i operacje utworzenia. Dwa różne korzenie
  pod tym samym kluczem wymagają decyzji lub bezpiecznej odmowy.
- **Rachunek bankowy** wymaga jawnego powiązania profili z zachowaniem
  ich oryginalnych identyfikatorów. **Transakcja CSV** podlega osobnej kontroli. Podobieństwo opisu lub kwoty jest niewystarczające.

## Klasyfikacja podglądu 6A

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

## Zatwierdzanie 6B

Podgląd zatwierdzalny symuluje zwykły odbiór i apply na odłączonej kopii. Pusty
cel bez aktywowanego dziennika przyjmuje oryginalne operacje. Wcześniejsza
aktywacja tworząca odrębne korzenie ustawień i innych rekordów pozostaje
odrębnym przypadkiem uzgodnienia, bez kasowania dziennika. Fabryczne rekordy
pustego celu mogą potwierdzić dokładnie odpowiadające im fabryczne operacje
źródła. Nie są używane jako dowód wspólnej historii. Odbiorca sprawdza zamknięty graf planowania na roboczej kopii.
Pozostałe jednostki przechodzą właściwe adaptery domenowe. Pełny wynik replay pustego celu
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

## Obowiązująca macierz odbioru punktu 6

Ten wykaz zastępuje wcześniejszą inwentaryzację z 9264e6e3. Dotyczy wyłącznie
wewnętrznego API, bez transmisji przez LAN. **Odtworzenie** oznacza, że
zamknięta historia na pustym celu przechodzi przez jeden zapis po walidacji.
**Odmowa** oznacza wymaganą ochronę danych. **Blokada** oznacza ograniczenie
funkcjonalne, również wtedy, gdy test poprawnie wykrywa odmowę.

Test **Firma** to `src/sync/onboarding.test.ts`, przypadek „verifies the
entire portable v12 graph”, z danymi z `tests/onboarding-fixture.ts`.
**Chromium** oznacza „full v12 company” w `tests/sync-journal.spec.ts`.
Oba porównują uporządkowane listy kluczy i SHA256 oraz oryginalne operacje
A → B → C. Firma wymaga dokładnie 22 rodzajów rekordów, w tym osobno settings i counters. Pozostałe nazwy
modułów wskazują pliki w `src/sync/`, o ile nie podano innego katalogu.

| Kryterium | Status | Moduł | Test potwierdzający | Ograniczenie, uzasadnienie lub zależność |
| --- | --- | --- | --- | --- |
| Źródło i pusty cel | Wdrożone | onboarding, onboarding-apply, data/atomic | Firma, Chromium, 6A | Cel bez aktywnego dziennika, danych użytkownika, zdjęć i stopera. Baza demo ma dane. Aktywacja i przygotowanie dowodów na A poprzedzają pomiar niezmienności źródła. |
| 1. clients | Odtworzenie i późniejsza edycja | basic, receiver | Firma, 6C | Żadnego dopasowania po nazwie. Zmiana notatki klienta wraca C → B → A. |
| 2. gardens ze strefami | Odtworzenie | basic, receiver | Firma, receiver.test „atomically creates” | Udowodniony klient. Strefa należy do ogrodu. |
| 3. materialCatalog | Odtworzenie | basic | Firma, receiver.test „supports catalog” | Identyfikatory przywołane w wizycie muszą być dostępne. |
| 4. visits z jobs, płatnościami, materiałami, czynnościami, timeHistory, visitDetails, settlement | Odtworzenie | visits, finance, onboarding-bootstrap | Firma, Chromium, 6B | Ogród i klient, ewentualne wystąpienie i materiały. Sprawdzono 3601 s, 17 501 gr robocizny i 3201 gr wpłaty. Bez nowych pomiarów i przeliczeń. |
| 5. reports bez lokalnych zasobów | Odtworzenie | report-documents, report-apply, report-registry | Firma, sync-reports.spec | Pełna rodzina, tożsamość w visits, źródłowy dowód z prepareSyncReports. Brak dowodu lub kolizja zatrzymują całe przyjęcie. |
| 6. counters/reportSequence | Odtworzenie | onboarding-bootstrap, report-apply | „split activation roots”, Firma | Historyczny licznik zachowany. Brak prawa do używania cudzej przestrzeni numeracji. |
| 7. settings/business | Odtworzenie | onboarding-factory | Firma, 6B | Domyślna stawka 189 na pustym celu. Nie oznacza uprawnienia do późniejszej zdalnej zmiany. |
| 8. expenseCategories | Odtworzenie | onboarding-bootstrap, finance | „split activation roots”, Firma | Słownik zawiera również archiwalne kategorie. Historia kosztu nie przywraca aktywności kategorii. |
| 9. expenseRules | Odtworzenie | onboarding-bootstrap, bank | Firma, bank.test „sequential mapping” | Spójny słownik, reguły nie klasyfikują ponownie dawnych operacji. |
| 10. expenseProfiles | Odtworzenie | bank, csv-account | Firma, bank.test | Identyfikator profilu nie jest potwierdzeniem rachunku. |
| 11. expenseImports | Odtworzenie | bootstrap, bank | Firma, bank.test „preactivation CSV” | Wraz z wydatkami CSV, po wymaganych profilach i wcześniejszych importach. Cykle między importami i niespójny audyt blokują zapis. |
| 12. expenses | Odtworzenie | finance, bank, bank-identity | Firma, bank.test | Koszty ręczne i CSV łącznie 19 646 gr. Historia ręcznego kosztu w zarchiwizowanej kategorii wymaga pojedynczego korzenia i wcześniejszego korzenia kategorii tego samego źródła. Zwykła edycja nie otrzymuje wyjątku. |
| 13. shoppingItems | Odtworzenie | finance, bootstrap | Firma, finance.test | Oryginalna wizyta i powiązany wydatek muszą istnieć. |
| 14. notes | Odtworzenie | basic, onboarding-bootstrap | Firma | Odwołania do wizyty i strefy sprawdzane na gotowym grafie. Pola zdjęcia wyzerowane w projekcji. |
| 15. todos | Odtworzenie | basic, onboarding-bootstrap | Firma | Analogiczna kontrola powiązań zadania. |
| 16. deskTombstones | Odtworzenie | basic, onboarding-bootstrap | Firma | Oryginalne identyfikatory rodzaju i usuniętego rekordu. |
| 17. workTemplates | Odtworzenie | onboarding-bootstrap | Firma, „split activation roots” | Fabryczne i własne z rewizją. Niezależne modyfikacje wymagają osobnego dowodu. |
| 18. checklists | Odtworzenie | onboarding-bootstrap | Firma | Plan ogrodu, kopia wzorca i lista wizyty. Bez lokalnych referencji fotografii. |
| 19. checklistTombstones | Odtworzenie | onboarding-bootstrap | Firma | Dowody usunięcia nie mogą zostać wymazane w replay. |
| 20. taskSchedules z care | Odtworzenie | onboarding-bootstrap | Firma, „split activation roots” | Oryginalne cykle i zależności. Bez generowania nowych terminów. |
| 21. taskOccurrences | Odtworzenie | onboarding-bootstrap, visits | Firma, „missing inverse parent” | Oryginalna data, cykl, seria, ewentualna wizyta i zwrotne odwołanie. Wspólna kontrola niezależnie od kolejności kluczy. |
| 22. availability | Odtworzenie | onboarding-bootstrap | Firma, „bounded admission batches” | Klucz dnia i rewizja, bez zmieniania zapisanych wizyt. |
| Wspólna historia i późniejsza edycja | Wdrożone | onboarding, onboarding-apply, receiver | 6A, 6B, Firma | Tylko dokładnie znane operacje i korzenie. Bootstrap planowania, szablonów i powiązanych wpisów nie daje ich ogólnej późniejszej synchronizacji. |
| Niezależni klienci, ogrody i wizyty | Wdrożone | onboarding-apply, onboarding-factory | 6C „admits distinct” | keep-independent, różne ID i identyczne fabryczne presety. Kolizja ID lub tombstone z odrębnymi korzeniami oznacza odmowę. |
| Niezależne stawki i zmienione presety | Odmowa bez dowodu | onboarding-apply | „independent settings safeguards”, 6C | RATE_REVIEW dla stawki, IDENTITY_REVIEW dla pozostałych. Zbieżność treści nie rozstrzyga tożsamości. |
| Rachunki, operacje i reimport | Wdrożone z odmową niejednoznacznych | csv-account, bank-identity, journal | Firma, bank.test „equal-amount”, „without an ID”, sync-journal.spec „CSV account evidence” | Zaufanie lokalne. Niezależna replika nie otrzymuje uprawnień przez sam dowód. |
| Podgląd, CAS, restart, quota, abort, retry | Wdrożone | onboarding-apply, onboarding-evidence, data/atomic | 6B, Chromium, „exact onboarding checkpoint” | Odpowiedź dopiero po zatwierdzeniu. UUID nie może opisać nowego żądania. |
| Niepełna historia lub niepodzielny zapis bez adaptera | Odmowa | onboarding-bootstrap, receiver | „incomplete and indivisible admissions”, „missing inverse parent” | Żadnej częściowej akceptacji. Nowy typ zapisu wymaga adaptera całej operacji. |
| Timer, photos, photoRestoreId, JPEG, miniatury, zaufanie i prywatne klucze | Lokalne | records, onboarding, data/atomic | Chromium, 6A, sync-journal.spec „real photo blobs” | Brak przenoszenia aktywnego pomiaru, plików lub tożsamości urządzenia. Zdjęcia należą do GM-011C. |
| Raport z wymaganym zdjęciem lub logo | Blokada całego planu | report-documents, report-apply, onboarding-apply | sync-reports.spec „onboarding refuses a source-only report” | Odmowa tworzenia fikcyjnego PDF jest docelowa. Niemożność przyjęcia reszty takiej bazy jest ograniczeniem punktu 6. |
| Spójne porcje dla pustego celu | Wdrożone do 4000 | causal, journal, receiver, onboarding-evidence | „bounded admission batches”, sync-journal.spec „two full batches” | 1999, 2000, 2001, 4000, odmowa 4001. Odrębne ograniczenia pamięci, złożoności i pakietów opisano poniżej. |
| Odtworzona kopia, reinstalacja, sprzeczna tożsamość | Odmowa | onboarding, data/atomic | 6A, sync-journal.spec „onboarding preview” | Brak wniosku o wspólnym przodku ze zgodności kopii. Restore-review wymaga kolejnego zatwierdzonego etapu. |

## Granice przygotowania i ponawiania

Wiele dni dostępności, wizyt i korekt daje tysiące operacji nawet na jednej
instalacji. Dla przykładu cztery osobne zapisy każdej z 500 wizyt dają 2000
operacji jeszcze przed dodaniem ustawień, klientów i dowodów. Przy pierwszej
aktywacji zastana wizyta z płatnościami jest jednym korzeniem. Liczba lat
ani liczba wierszy CSV nie przekłada się więc wprost na rozmiar dziennika.

Dla pustego celu odbiorca sprawdza uporządkowaną historię w co najwyżej dwóch
porcjach po 2000 operacji. Każda porcja zachowuje kontrolę UUID, dot, wektorów,
pochodzenia, danych wejściowych i poprzedniej wartości. Indeks rozróżnia
pierwszy zapis od ponownej zmiany klucza, w tym projekcję localTimeBranches.
Pełna oferta i jej odłączony stan roboczy pozostają w pamięci. To nie jest
strumieniowy transfer sieciowy. Po błędzie trzeba ponowić całość. Zapis
Data, journal, receiver, checkpointu i jednego dowodu wykonuje się w jednej
transakcji. Poprawny prefiks nie jest potwierdzeniem części bazy.

Przy bootstrap-empty dowód jest pierwszą operacją lokalną. Unikalne UUID
muszą pokrywać dokładnie wszystkie operacje kontekstu przyczynowego.
Krótsza lista jest odrzucana także przy zmianie wersji dowodu.

Dowód v1 pozostaje ograniczony do 2000 źródeł. Dowód v2 dla 2001–4000
źródeł wymaga bootstrap-empty i obsługującego go odbiorcy. Starsza aplikacja
odmówi odczytu nowego dowodu. Data v12, techniczna wersja IndexedDB v2
i format JSON/ZIP nie ulegają zmianie. Tryby join-shared i keep-independent
zachowują dotychczasową granicę 2000 operacji oferty. Na B dochodzi nowa
operacja dowodu, więc A z dokładnie 4000 operacji mieści się na B, a pełna
oferta B licząca 4001 operacji nie mieści się na C. Limit dotyczy całej
historii źródłowej, łącznie z dowodami.

Limit dwóch porcji ogranicza pracę przed pojedynczym zatwierdzeniem.
Nadal obowiązują 8 MiB na operację, 64 MiB na rejestry, 20 000 operacji
dziennika, 2000 luk, limit złożoności JSON i dostępna quota urządzenia.
Również poniżej 4000 mogą wywołać odmowę. Test graniczny mierzy historię
dni dostępności. Nie gwarantuje wydajności dla 4000 rozbudowanych wizyt
z raportami na telefonie. Kodek pakietów nadal dopuszcza 2000 operacji
i 10 MiB na pakiet. Nie podłączono go do transportu biznesowego.

Większe historie wymagają etapowego przygotowania ze spisem operacji,
skrótami porcji i wspólnym tokenem źródła. Trzeba zweryfikować komplet,
zależności oraz końcową projekcję przed pojedynczą publikacją i zapewnić
weryfikowalny dowód zbiorczy przy kolejnym przekazaniu. Pełne archiwum
jest potrzebne przy wyjściu poza bezpieczne granice aktywnego dziennika
lub konieczności odtworzenia dawnych dowodów. Nie wolno skracać dziennika
przez usunięcie starych zdarzeń albo tombstones.

## Kiedy potrzebny jest dodatkowy dowód

Stawka domyślna nie zmienia zapisanej stawki wizyty ani wystawionego raportu.
Jednak samo ustawienie tej samej kwoty na obu urządzeniach nie dowodzi
wyboru jednej historii. Obecny dowód keep-independent nie wskazuje takiej
decyzji. Przed odblokowaniem trzeba związać oba źródła i końcowe operacje,
obie stawki i wybór operatora z CAS oraz zweryfikować pojedynczą operację
rozstrzygającą również na C. Kategorie, reguły i szablony są powiązane
z innymi rekordami. Nie wolno rozstrzygać ich tym samym skrótem.

Osobne zdjęcie w galerii nie blokuje przyjęcia bazy. Wystawiony raport
z lokalnym plikiem blokuje je przez REPORT_ASSETS_REQUIRED. W v12 nagłówki
wizyty są budowane z kompletnych jobs[].reports. Aby przenieść pozostałe
dane bez plików, trzeba uzgodnić reprezentację potwierdzonego nagłówka
source-only poza Data, uwzględnić ją przy projekcji, edycjach i wersjonowaniu
raportów oraz sprawdzić jej przekazanie do C. Do tego czasu nie oznaczamy
częściowej wizyty jako zastosowanej. Nie należy usuwać oryginalnego raportu
ani fotografii w celu dołączenia urządzenia.
