# Sonora

Oficjalne miejsce publikacji aktualizacji Sonory dla Windows, macOS i Androida.

## Jak zaktualizować Sonorę

Otwórz **Aktualizacje** w aplikacji i wybierz **Sprawdź aktualizacje**. Na Androidzie użyj przycisku ze strzałką w dół na ekranie **Sesje**. Gdy pojawi się nowa wersja, pobierz ją, zapisz sesję i potwierdź instalację.

Windows 1.4.1, macOS 1.3.1 i Android 1.3.1 rozpoczynają pobieranie aktualizacji z GitHuba. Jeśli korzystasz z wcześniejszej wersji z przyciskiem **Aktualizacje**, najpierw zainstaluj przez ten przycisk wersję przejściową. Po ponownym uruchomieniu Sonory adres zmieni się automatycznie.

Wersje z obsługą małych aktualizacji mogą pobrać tylko zmienione części i odtworzyć pełną wersję na urządzeniu. Rozmiar pobrania zobaczysz w oknie **Aktualizacje**. Pliki `.delta` są przeznaczone dla aplikacji. Do instalacji ręcznej pobierz pełny instalator dla swojego systemu.

## Pliki w wydaniach

W [wydaniach](https://github.com/mederak/Sonora-releases/releases) szukaj pliku dla swojego systemu. Poszczególne platformy mogą mieć różne numery wersji.

| System | Końcówka nazwy instalatora |
| --- | --- |
| Windows 10 i 11 x64 | `-Windows-x64.exe` |
| macOS 26 lub nowszy na Apple Silicon | `-macOS-arm64.dmg` |
| Android 9 lub nowszy na ARM64 i x86-64 | `-Android.apk` |

Plik `Sonora-aktualizacje.json` zawiera podpisaną listę wersji, którą odczytuje aplikacja. Wydanie startowe zawiera wyłącznie tę listę. Instalatory pojawią się wraz z kolejnymi wersjami. Archiwa **Source code** dotyczą samego repozytorium wydań.

## Publikacja dla osób z prawem zapisu

1. Przygotuj i przetestuj instalator. W katalogu projektu aplikacji wykonaj `npm run release:stage -- windows`, `npm run release:stage -- mac` lub `npm run release:stage -- android`. Polecenie tworzy szkic wydania. Zapisz wyświetloną wersję i sumę SHA-256.
2. Otwórz [Publikuj aktualizację Sonory](https://github.com/mederak/Sonora-releases/actions/workflows/publish-update.yml) i wybierz **Run workflow** z gałęzi `main`. Domyślny tryb `check` sprawdza konfigurację bez podpisywania i bez publikacji.
3. Aby opublikować szkic, wybierz `publish`, wskaż system i wpisz wersję, SHA-256 oraz krótki publiczny opis zmian. Po uruchomieniu poczekaj na potwierdzenie pobrania. Każdy system publikuj osobno. Nie publikuj szkicu ręcznie.

Kod w tym repozytorium służy do sprawdzania i publikowania wydań. W polach procedury oraz w zgłoszeniach nie umieszczaj kluczy, tokenów ani prywatnych danych.
