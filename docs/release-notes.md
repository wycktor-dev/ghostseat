**Someone who could send but not receive now has a second way to connect.**

- On some computers the engine of the app reaches the others and its window does not, so a camera or a stream never arrived. When the direct connection takes more than about 4 seconds, the window now also tries through the engine, inside the same computer. Nothing goes through a third computer.
- It was reproduced here with two simulated home networks, and not yet on the computer that had the problem. Please report how it goes.
- **Copy log** now says which kinds of address each side found when a connection fails, without the addresses.
- The log no longer reports a freeze when nobody was receiving the full quality.

What came in 0.9.3: [release notes](https://github.com/wycktor-dev/ghostseat/releases/tag/v0.9.3-beta).

### Install

Already have it? It updates by itself. Otherwise:

**Windows:** download `Ghostseat-Setup.exe` and open it. Windows warns about an unknown publisher, because the installer has no paid signature. Choose *More info* and then *Run anyway*.

**Linux:**

```sh
flatpak install --user https://wycktor-dev.github.io/ghostseat/ghostseat.flatpakref
```

No Flatpak? `Ghostseat-Linux.AppImage` also updates itself.
