**A maintenance version: the app works the same as 0.9.5.**

- The tool that builds the installers has newer libraries, without the flaws made public this week. They never were inside the app.
- Two automatic tests that failed now and then, without anything wrong in the app, are firm now.

What came in 0.9.5, with the connection fix for difficult routers: [release notes](https://github.com/wycktor-dev/ghostseat/releases/tag/v0.9.5-beta).

### Install

Already have it? It updates by itself. Otherwise:

**Windows:** download `Ghostseat-Setup.exe` and open it. Windows warns about an unknown publisher, because the installer has no paid signature. Choose *More info* and then *Run anyway*.

**Linux:**

```sh
flatpak install --user https://wycktor-dev.github.io/ghostseat/ghostseat.flatpakref
```

No Flatpak? `Ghostseat-Linux.AppImage` also updates itself.
