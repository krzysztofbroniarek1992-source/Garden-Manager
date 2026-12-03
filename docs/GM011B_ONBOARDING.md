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
| 6A. Podgląd i rozpoznawanie źródła | Implementacja do kontroli CI | onboarding.test.ts, sync-journal.spec.ts, captureSyncOnboarding |
| 6B. Wypełnienie pustej bazy i dołączenie wspólnej historii | Otwarte | Kontrolowany zapis operacji, trwałe potwierdzenie, CAS i restart. |
| 6C. Niezależne bazy | Otwarte | Jawna decyzja dla bezpiecznych przypadków oraz odmowa bez dowodu wspólnej tożsamości. |
| 6D. Rachunki CSV | Otwarte | Niezmienny dowód powiązania rachunku, odrębna ocena transakcji i dotychczasowe reguły bankowe. |
| 6E. Odbiór techniczny | Otwarte | Trzy trwałe repliki, Chromium i pełna regresja końcowego SHA. |
