**A viewer behind a difficult router now gets the camera and the stream.**

- Some routers take the first packet of a stranger badly: from then on they send yours through another port, and the two computers never meet. The streamer always sent first, so a person behind such a router could stream and never watch. When there is no connection after about 4 seconds, the viewer now sends first. The app remembers what worked, and the next connections start right.
- It was reproduced with two simulated homes, where 0.9.4 fails the same way and this version connects. The computer that had the problem still has to confirm it. Only the viewer needs the update.
- The second way of 0.9.4, through the engine, is gone: it was made for another cause, and it did not help.
- When picking what to share in a short window, **Stream** and **Cancel** stay in view.
- On Windows, the log says which rules the firewall keeps for the app, to find out why it asks again for a permission already given.
- **Server:** removing someone in the panel no longer blocks their device. They come back by typing the keyword, and whoever was blocked before can too.
- The log no longer says that the network of the window is restricted just because the computer has more than one network card.

What came in 0.9.3: [release notes](https://github.com/wycktor-dev/ghostseat/releases/tag/v0.9.3-beta).

### Install

Already have it? It updates by itself. Otherwise:

**Windows:** download `Ghostseat-Setup.exe` and open it. Windows warns about an unknown publisher, because the installer has no paid signature. Choose *More info* and then *Run anyway*.

**Linux:**

```sh
flatpak install --user https://wycktor-dev.github.io/ghostseat/ghostseat.flatpakref
```

No Flatpak? `Ghostseat-Linux.AppImage` also updates itself.
