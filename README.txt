AT PARTY BLIND TEST — VERSION EN LIGNE MULTI-APPAREILS

Cette version utilise un serveur Node.js + Socket.IO. Elle fonctionne pour des joueurs sur des réseaux/Wi-Fi différents, une fois publiée sur un hébergeur Internet. Le QR code affiche le lien du site en ligne.

PUBLICATION SIMPLE SUR RENDER (nécessite un compte Render et GitHub)
1. Dézippe le dossier.
2. Mets les fichiers sur GitHub dans un nouveau dépôt.
3. Sur Render, crée un « Web Service » à partir de ce dépôt.
4. Build Command : npm install
5. Start Command : npm start
6. Render fournit une URL publique HTTPS, par exemple https://ton-jeu.onrender.com
7. Ouvre cette URL sur l'ordinateur animateur : le QR code apparaît automatiquement.
8. Les joueurs scannent ce QR code avec l'appareil photo de leur téléphone, puis choisissent « Joueur ».
Ils peuvent utiliser des Wi-Fi ou réseaux mobiles différents.

Pour lancer en local pour tester :
- Installer Node.js LTS
- Dans ce dossier : npm install puis npm start
- Naviguer vers http://localhost:3000

Important :
- Il faut publier le site pour qu'il soit accessible partout. Le ZIP seul ne crée pas une adresse publique.
- La musique locale est jouée seulement sur l'ordinateur animateur (les joueurs n'ont pas besoin de l'écouter depuis leur téléphone).
- La partie en cours est stockée en mémoire du serveur; si le serveur redémarre, elle est réinitialisée.
- Garde le lien de la partie privé. Version de démonstration; aucune authentification admin n'est prévue.
