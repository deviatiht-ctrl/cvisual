# CVisual Local Photo Bridge

Sistèm sa a pèmèt kliyan yo wè epi chwazi foto ki lou yo **dirèkteman depi laptop ou**, san w pa bezwen upload gwo dosye 10 GB sou sèvè a.

## Kòman li fonksyone
1. **Foto orijinal yo rete sou laptop ou** — zero espas sèvè itilize.
2. **Konpresyon + Watermark otomatik:** chak foto transfòme otomatikman an aperçu lejè (~60 KB, 900px) ak filigrane `CVISUAL • APERCU` sou imaj la menm (kliyan an pa ka telechaje orijinal la).
3. **Telechajman final sèlman lè w fini travay:** lè w fin retouche foto kliyan an chwazi yo, mete yo nan yon sou-dosye ki rele `final/` (oswa `retouche/`) anndan dosye shoot la, epi aktive **"Autoriser téléchargement"** nan Admin > Sélection Photos.

## Etap pou itilize sou Windows
1. Enstale Python 3 ak `cloudflared` (yon sèl fwa):
   ```powershell
   winget install --id Cloudflare.cloudflared
   ```
2. Double-klike sou `start-bridge.bat`.
3. Glise dosye shoot la (oswa dosye prensipal ki gen tout dosye kliyan yo) nan fenèt la.
4. Kopye lyen `https://xxxx.trycloudflare.com` ki parèt la epi kole l nan **Admin > Sélection Photos** pou galri kliyan an.
5. Kliyan an ale sou `pages/selection.html`, antre kòd li a (egz. `CVIS-4829`), wè tout foto yo, epi chwazi kantite ki nan fòfè li a.
6. Nan **Admin > Sélection Photos**, ou wè tout foto li chwazi yo + yon bouton pou telechaje yon script `.bat` ki kopye sèlman foto li chwazi yo nan yon dosye `A_Retoucher/`!
