# Contributing to GeminiOVO

Start with the [player interaction design](<docs/00. 顶层：伙伴通用交互.md>). Describe the underlying player action and the observable effect. Keep the implementation reusable across targets, items and modded interfaces.

```powershell
$env:JAVA_HOME = "$env:USERPROFILE\.jdks\jdk-17"
Set-Location forge
.\gradlew.bat --no-daemon reviewGate check
```

Keep offline checks and in-game observations separate. Verify movement and animations from another player's view. Strip tokens, pairing links, private inventories and player identities from any shared material.
