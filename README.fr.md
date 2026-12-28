<h1 align="center">
  <a href="https://getleon.ai"><img width="96" src="apps/desktop/packaging/icons/shell.png" alt="Leon"></a><br>
  Leon
</h1>

<p align="center">Votre assistant IA personnel open source.</p>

<p align="center">
  <em>Internet a assez d'AI slop.<br>
  Nous avons commencé le développement de Leon en 2017, par pure passion pour l’IA personnelle, au point d’en faire une obsession.</em>
</p>

<p align="center">
  🇬🇧 <a href="./README.md">English</a> ·
  🇨🇳 <a href="./README.zh-CN.md">简体中文</a> ·
  🇫🇷 <a href="./README.fr.md">Français</a>
</p>

<p align="center">
  <a href="https://discord.gg/MNQqqKg"><img src="https://img.shields.io/badge/Discord-%235865F2.svg?style=for-the-badge&logo=discord&logoColor=white" alt="Rejoindre Leon sur Discord" /></a>
  <a href="https://github.com/leon-ai/leon/blob/develop/LICENSE.md"><img src="https://img.shields.io/badge/License-MIT-1c75db?style=for-the-badge" alt="Licence MIT" /></a>
</p>

<p align="center">
  <a href="https://x.com/grenlouis">Suivre les avancées sur X / @grenlouis</a> ·
  <a href="https://getleon.ai">Site web</a> ·
  <a href="https://leonai.substack.com/subscribe">Newsletter</a> ·
  <a href="http://roadmap.getleon.ai">Roadmap</a> ·
  <a href="https://blog.getleon.ai/the-story-behind-leon/">Histoire</a>
</p>


---

## Installer Leon

**Leon Desktop est en pré-alpha.** Ouvrez Leon pour terminer la configuration. Les mises à jour se téléchargent en arrière-plan.

| Plateforme | Téléchargement |
| --- | --- |
| <img src=".github/assets/platforms/macos.svg" width="20" height="20" alt=""> macOS (Apple silicon) | [.dmg][mac-arm64] |
| <img src=".github/assets/platforms/windows.svg" width="15" height="15" alt=""> Windows (x64) | [.exe][win-x64] |
| <img src=".github/assets/platforms/linux.svg" width="20" height="20" alt=""> Linux (Intel/AMD x64) | [.deb][deb-x64] · [AppImage][appimage-x64] |
| <img src=".github/assets/platforms/linux.svg" width="20" height="20" alt=""> Linux (ARM64) | [.deb][deb-arm64] · [AppImage][appimage-arm64] |

**Windows** peut afficher un avertissement. L’installateur n’est pas signé en attendant notre certificat de signature.

[mac-arm64]: https://github.com/leon-ai/leon/releases/download/v2.0.0-alpha.0.44/leon-desktop-2.0.0-alpha.0.44-mac-arm64.dmg
[win-x64]: https://github.com/leon-ai/leon/releases/download/v2.0.0-alpha.0.44/leon-desktop-2.0.0-alpha.0.44-win-x64.exe
[appimage-x64]: https://github.com/leon-ai/leon/releases/download/v2.0.0-alpha.0.44/leon-desktop-x86_64.AppImage
[deb-x64]: https://github.com/leon-ai/leon/releases/download/v2.0.0-alpha.0.44/leon-desktop-2.0.0-alpha.0.44-linux-amd64.deb
[appimage-arm64]: https://github.com/leon-ai/leon/releases/download/v2.0.0-alpha.0.44/leon-desktop-arm64.AppImage
[deb-arm64]: https://github.com/leon-ai/leon/releases/download/v2.0.0-alpha.0.44/leon-desktop-2.0.0-alpha.0.44-linux-arm64.deb

<details>
<summary>Lancer Leon depuis les sources</summary>

- macOS, Linux ou Windows
- [Node.js](https://nodejs.org/) >= 24

```sh
# Cloner le dépôt
git clone --depth 1 https://github.com/leon-ai/leon.git

# Aller à la racine du projet
cd leon

# Installer pnpm
npm install --global pnpm@latest

# Installer les dépendances
pnpm install

# Lancer Leon
pnpm start
```

- Suivez les étapes de configuration pendant `pnpm install`.
- Ouvrez **[http://localhost:5366/](http://localhost:5366/)** pour accéder à la nouvelle application web.
- Lancez `pnpm run check` pour vérifier votre installation.
- Utilisez la branche [`master`](https://github.com/leon-ai/leon/tree/master) pour retrouver la version précédente, avant le fonctionnement agentique.

</details>

## Quelques mots avant la 2.0

Hello, moi c'est Louis 👋

J'ai commencé à travailler sur Leon en 2017 et j'ai publié la première version open source en 2019. Depuis, je n'ai pas arrêté.

L'idée est toujours la même. Un assistant IA personnel qui apprend à vous connaître, se souvient de ce qui compte pour vous, et vous aide dans votre vie de tous les jours.

**L'humain au centre.** J'ai envie que Leon soit chaleureux, accueillant, et fait avec soin. Un endroit où l'on peut créer et avancer à son rythme. Découvrez [notre philosophie](#philosophie).

## Leon en action

Essayez de confier à Leon une tâche pour laquelle vous aimeriez un coup de main.

Aurora est la bibliothèque de composants de Leon. Elle permet d'afficher des graphiques interactifs, des formulaires et des réponses visuelles directement dans vos conversations.

Vibes fait entrer un peu du monde extérieur dans l'application, avec des ambiances qui suivent les saisons, le moment de la journée et la météo.

J'ai simplement demandé à Leon « Montre comment rechercher des sessions en enregistrant un nouveau tutoriel ». Voici la vidéo qu'il a créée.

https://github.com/user-attachments/assets/90d0880a-7e87-4063-a5bb-09d400da6bc0

Cliquez sur une image pour l’agrandir.

| La nouvelle application web et vibes | Planification et exécution des tâches |
| --- | --- |
| <a href="./.github/assets/previews/web-app-vibes-light.png#gh-light-mode-only"><img src="./.github/assets/previews/web-app-vibes-light.png#gh-light-mode-only" width="400" alt="Application web Leon complète avec une ambiance vibes de soirée pluvieuse"></a><a href="./.github/assets/previews/web-app-vibes-dark.png#gh-dark-mode-only"><img src="./.github/assets/previews/web-app-vibes-dark.png#gh-dark-mode-only" width="400" alt="Application web Leon complète avec une ambiance vibes de soirée pluvieuse"></a> | <a href="./.github/assets/previews/task-planning-light.png#gh-light-mode-only"><img src="./.github/assets/previews/task-planning-light.png#gh-light-mode-only" width="400" alt="Application web Leon complète avec un plan d'exécution et la sortie d'un outil"></a><a href="./.github/assets/previews/task-planning-dark.png#gh-dark-mode-only"><img src="./.github/assets/previews/task-planning-dark.png#gh-dark-mode-only" width="400" alt="Application web Leon complète avec un plan d'exécution et la sortie d'un outil"></a> |

| Interface générée avec des courbes de tendance | Interface générée avec un diagramme en barres |
| --- | --- |
| <a href="./.github/assets/previews/generative-trends-light.png#gh-light-mode-only"><img src="./.github/assets/previews/generative-trends-light.png#gh-light-mode-only" width="400" alt="Application web Leon complète avec les tendances des ventes mensuelles et régionales"></a><a href="./.github/assets/previews/generative-trends-dark.png#gh-dark-mode-only"><img src="./.github/assets/previews/generative-trends-dark.png#gh-dark-mode-only" width="400" alt="Application web Leon complète avec les tendances des ventes mensuelles et régionales"></a> | <a href="./.github/assets/previews/generative-bars-light.png#gh-light-mode-only"><img src="./.github/assets/previews/generative-bars-light.png#gh-light-mode-only" width="400" alt="Application web Leon complète avec une comparaison interactive des ventes trimestrielles"></a><a href="./.github/assets/previews/generative-bars-dark.png#gh-dark-mode-only"><img src="./.github/assets/previews/generative-bars-dark.png#gh-dark-mode-only" width="400" alt="Application web Leon complète avec une comparaison interactive des ventes trimestrielles"></a> |

| Connecter vos outils | Un coup de main pour coder |
| --- | --- |
| <a href="./.github/assets/previews/tool-connection-light.png#gh-light-mode-only"><img src="./.github/assets/previews/tool-connection-light.png#gh-light-mode-only" width="400" alt="Application web Leon complète avec la configuration de la connexion Spotify"></a><a href="./.github/assets/previews/tool-connection-dark.png#gh-dark-mode-only"><img src="./.github/assets/previews/tool-connection-dark.png#gh-dark-mode-only" width="400" alt="Application web Leon complète avec la configuration de la connexion Spotify"></a> | <a href="./.github/assets/previews/coding-light.png#gh-light-mode-only"><img src="./.github/assets/previews/coding-light.png#gh-light-mode-only" width="400" alt="Application web Leon complète avec du code TypeScript et sa sortie"></a><a href="./.github/assets/previews/coding-dark.png#gh-dark-mode-only"><img src="./.github/assets/previews/coding-dark.png#gh-dark-mode-only" width="400" alt="Application web Leon complète avec du code TypeScript et sa sortie"></a> |

## Pensé pour l'IA personnelle

Un bon modèle compte. Tout ce qui l'entoure aussi. Leon a sa propre boucle d'agent continue, exécute ses outils dans des workers isolés, gère son contexte de façon progressive et s'appuie sur une mémoire à plusieurs niveaux. Voici quelques-uns des choix techniques derrière Leon.

- **Charger ce qui est utile à la tâche en cours.** Leon charge progressivement le contexte et les instructions des outils, jusqu'à la fonction dont il a besoin. Les résultats volumineux sont conservés dans des fichiers séparés, et les échanges anciens sont condensés au besoin pour garder un contexte de travail pertinent.
- **Donner une vraie place aux outils.** Les outils déclarent leurs fonctions, leurs paramètres, leurs dépendances et leurs binaires. Les étapes de préparation et d'exécution sont définies dans le code, ce qui permet à Leon de réutiliser un outil déjà prêt dès qu'il en a besoin.
- **Garder des workflows prévisibles.** Les skills natifs suivent des actions explicites. Les skills d'agent guident la boucle d'agent dans des tâches plus souples. Les deux utilisent le même système d'outils.
- **Se souvenir de ce qui est utile.** Leon conserve du contexte temporaire, des faits et préférences durables, des résumés quotidiens et une mémoire des échanges récents, le tout isolé par profil. Il retrouve les informations pertinentes au besoin et peut consulter les conversations d'origine pour vérifier un détail exact.
- **Agir, observer et corriger le tir.** Leon vérifie les résultats de ses actions et s'appuie sur les retours des outils pour décider de la suite dans sa boucle d'agent, y compris quand une action échoue. Les appels d'outils indépendants peuvent s'exécuter en parallèle dans des workers isolés.

### Comprendre le projet actuel

Pendant que la nouvelle documentation prend forme, ces fichiers de contexte générés peuvent vous aider à vous repérer. Consultez le code source pour les détails.

- [`core/context/LEON.md`](./core/context/LEON.md) décrit l'identité, le comportement et les capacités de Leon.
- [`core/context/ARCHITECTURE.md`](./core/context/ARCHITECTURE.md) explique comment le runtime, la mémoire, les outils, les skills et les clients s'articulent.

## L'IA personnelle à l'épreuve des faits

Nous développons Leon pour repousser les limites de l'IA personnelle. Dans les comparatifs que nous avons publiés, Leon obtient les meilleurs scores globaux sur les tâches retenues de WildClawBench et PinchBench.

Vous trouverez le détail des résultats, la méthode d'évaluation et ses limites sur **[benchmarks.getleon.ai](https://benchmarks.getleon.ai/)**.

## Philosophie

J'adore travailler sur l'IA personnelle. J'y ai consacré des années et j'ai encore tellement de choses à essayer. J'ai envie qu'on prenne plaisir à développer Leon, qu'on comprenne ce qu'on fait et qu'on garde aussi du temps pour la vie en dehors des écrans.

Il y a déjà assez de bruit autour de l'IA. Je veux que vous puissiez ouvrir Leon, vous sentir chez vous et avancer à votre rythme. C'est ce que je veux pour la 2.0. Une appli chaleureuse, accueillante et soignée.

J'ai commencé à développer Leon en 2017 parce que j'aimais l'IA personnelle et que je voulais voir jusqu'où elle pouvait aller. Aujourd'hui, c'est facile de reprendre la boucle d'agent de quelqu'un d'autre, d'y ajouter une surcouche et de clamer sur Internet qu'on a créé le meilleur assistant. Développer notre propre boucle, c'est se demander ce que Leon doit retenir, comment il doit utiliser ses outils et quoi faire quand ça tourne mal. Et ce sont là quelques exemples parmi bien d'autres.

Plus on creuse, plus les questions s'enchaînent, et parfois ça devient carrément philosophique. Qu'est-ce que ça veut dire, pour un assistant, de vous connaître ? Quand doit-il prendre l'initiative ? Quand vaut-il mieux qu'il s'efface ? Avec notre propre boucle, on peut repenser le fonctionnement de Leon jusque dans les moindres détails. Avec une surcouche, on doit composer avec les choix de ceux qui ont développé la boucle. Pouvoir faire ces choix nous-mêmes, c'est une des choses que j'aime le plus dans le développement de Leon.

L'engouement finit par retomber. Les doctorats se terminent, les financements s'épuisent et le prochain objectif trimestriel arrive vite. À mon avis, les projets qui dureront sont ceux que portent des gens un peu obsédés par ce qu'ils font, qui croient en leur projet et se soucient vraiment des personnes à qui il s'adresse. C'est dans cet esprit que je veux faire grandir Leon.

- **Le savoir-faire humain compte toujours.** L'IA nous aide à développer Leon, à apprendre et à améliorer notre travail. On prend aussi le temps de comprendre, de décider et de vérifier le résultat. Je veux qu'on soit fiers de ce qu'on apporte à Leon. Même avec l'aide de l'IA et des agents de code, je veux qu'on garde ces petits moments où l'on se dit « oui, je l'ai fait ! ».

- **Votre IA personnelle devrait vous appartenir.** Un assistant qui vous connaît bien va garder des choses importantes pour vous. C'est une responsabilité. Leon est open source, peut tourner sur votre propre machine, et prend en charge des modèles locaux ou distants. C'est vous qui choisissez les modèles et les services auxquels vous le connectez.

- **L'open source, c'est aussi des gens.** L'avenir de Leon dépend de la communauté qu'on construit et de l'accueil qu'on réserve à celles et ceux qui nous rejoignent. J'aimerais qu'en passant par ici, vous ayez l'impression de retrouver des amis en ligne. Vous pouvez lancer une idée encore un peu floue, nous montrer ce que vous avez créé ou donner un coup de main à quelqu'un qui débute. On prévoit des appels réguliers, ouverts à toute la communauté, pour discuter avec les membres de l'équipe qui développe Leon au quotidien, échanger des idées et choisir ensemble ce qu'on va créer ensuite. C'est comme ça que j'aimerais qu'on fasse avancer Leon ensemble.

- **On a le temps de faire les choses avec soin.** J'ai envie que Leon vous aide à faire de la place pour vos idées, votre créativité et les gens autour de vous. C'est aussi l'esprit dans lequel on développe Leon. Une amélioration réfléchie, une bonne conversation, un correctif utile. Ces choses-là comptent.

J'en parle davantage dans [Avant Leon AI 2.0, j'ai envie de vous dire ceci](https://blog.getleon.ai/before-leon-ai-2-0-i-want-to-say-this/).

## Écrivons la suite ensemble

Si vous suivez Leon depuis des années, merci d'être restés. Si vous venez de découvrir le projet, bienvenue. Je suis content que vous soyez là.

Pendant longtemps, j'ai limité les contributions parce que je réécrivais Leon et que je faisais souvent des changements incompatibles avec ce qui existait déjà. C'est pour cela que le nombre de contributeurs est encore petit. Je voulais poser de meilleures bases avant de demander aux gens d'y investir leur temps.

**Plus de 130 personnes ont exprimé leur envie de contribuer à Leon AI.** Ça me touche beaucoup.

Après la première alpha de la 2.0, on réunira cette communauté pour améliorer Leon ensemble. On échangera des idées, on se retrouvera en appel, on créera des choses utiles et on s'entraidera. J'ai envie que chacun se sente à l'aise pour poser des questions et partager ce qu'il aime faire.

Un endroit où l'on connaît les gens derrière les pseudos. Où l'on respecte le temps et les opinions de chacun. Où il fait bon passer un moment, même quand on cherche encore comment s'y prendre.

Vous pouvez **[rejoindre notre Discord](https://discord.gg/MNQqqKg)** pour nous rencontrer et suivre ce qui se passe.

Si vous avez envie de contribuer au projet, dites-le-moi en remplissant ce **[formulaire](https://forms.gle/6PCG2D5rYo1q8tKMA)**. Ça m'aide à mieux vous connaître et à organiser la suite pendant qu'on prépare l'alpha.

Vous pouvez aider avec le code, les tests, la documentation, le design, la traduction, des vidéos ou l'accueil des nouveaux. Pas besoin d'être développeur pour apporter quelque chose de précieux.

Pour l'instant, le serveur et l'interface bougent encore pas mal. J'organise les contributions en gardant cela en tête, pour donner à chacun un point de départ utile et respecter le temps qu'il nous offre.

J'ai vraiment hâte de voir ce qu'on va créer ensemble.

## Cocorico !

Je suis français moi aussi, même si je vis aujourd'hui à Shenzhen. Ça me ferait vraiment plaisir de continuer à développer Leon avec vous. Faisons grandir ensemble un assistant IA personnel à la pointe, avec du savoir-faire, de la passion et cette petite fierté de se dire « oui, on l'a fait ! ». Un beau projet open source français, ouvert à tout le monde. Cocorico 🐓

## Le projet d'une vie

J'ai commencé à développer Leon bien avant cette nouvelle vague d'IA. Ce qui nous motive aujourd'hui, c'est ce qui m'a donné envie de commencer : le plaisir de construire et l'envie de créer un assistant personnel sur lequel on pourra compter pendant des années.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./.github/assets/star-history-dark.svg">
  <img alt="Historique des étoiles GitHub de Leon" src="./.github/assets/star-history-light.svg">
</picture>

## Suivre l'aventure

Je partage les avancées surtout sur **[X / @grenlouis](https://x.com/grenlouis)**. Vous pouvez aussi suivre l'aventure avec les liens ci-dessous.

- [Newsletter](https://leonai.substack.com/subscribe)
- [Blog](https://blog.getleon.ai)
- [Roadmap](http://roadmap.getleon.ai)
- [Issues GitHub](https://github.com/leon-ai/leon/issues)
- [YouTube](https://www.youtube.com/channel/UCW6mk6j6nQUzFYY97r47emQ)

Pour en savoir plus sur les débuts du projet, vous pouvez lire [l'histoire de Leon](https://blog.getleon.ai/the-story-behind-leon/).

## Auteur

**Louis Grenard** ([@grenlouis](https://x.com/grenlouis))

## Soutenir Leon

Si vous souhaitez nous aider à consacrer du temps à ce projet, vous pouvez [soutenir Leon financièrement](http://sponsor.getleon.ai).

Leon est partagé sous [licence MIT](./LICENSE.md).

## Merci

| ![Logo OpenAI.](./.github/assets/thanks/openai-logo-light-mode.svg?v=3#gh-light-mode-only)![Logo OpenAI.](./.github/assets/thanks/openai-logo-dark-mode.svg?v=3#gh-dark-mode-only) | ![Logo JetBrains.](./.github/assets/thanks/jetbrains-mono-black.svg?v=3#gh-light-mode-only)![Logo JetBrains.](./.github/assets/thanks/jetbrains-mono-white.svg?v=3#gh-dark-mode-only) | ![Logo SignPath.](./.github/assets/thanks/signpath-logo-light-mode.svg?v=3#gh-light-mode-only)![Logo SignPath.](./.github/assets/thanks/signpath-logo-dark-mode.svg?v=3#gh-dark-mode-only) | ![Logo MacStadium.](./.github/assets/thanks/macstadium-logo-light-mode.svg?v=3#gh-light-mode-only)![Logo MacStadium.](./.github/assets/thanks/macstadium-logo-dark-mode.svg?v=3#gh-dark-mode-only) |
| :---: | :---: | :---: | :---: |
| [openai.com](https://openai.com/form/codex-for-oss/) | [jb.gg/OpenSource](https://jb.gg/OpenSource) | [signpath.org](https://signpath.org/) | [macstadium.com](https://macstadium.com/company/opensource) |
