# TCG Card Scanner

Scan Pokémon, Magic: The Gathering, Digimon and One Piece cards with your webcam, confirm the match, and add a row to a Google Sheet with the card's name, set, number, printing, condition, language and TCGplayer Market Price. It can also give each card a storage-box number (A0001, A0002, …) and records color identity, card type, subtype and mana value (or cost), so you can search your collection when building a deck. **Update prices** brings the prices of all your saved cards up to date, and **Export for Mana Pool** makes a file for selling your Magic cards there.

Everything runs on your computer. There are no accounts, API keys or subscriptions. It needs an internet connection to look up cards and prices.

## What you need

- A Windows PC with a webcam (1080p or better works best), and Chrome or Edge.
- [Python](https://www.python.org/downloads/) 3.9 or newer. While installing it, tick **Add python.exe to PATH**. Nothing else has to be installed.
- A Google account, only if you want the cards in a Google Sheet. Without one, they're saved in a file you can open in Excel.

It was made and tested on Windows. The program uses nothing that only Windows has, so on a Mac or Linux `python3 server.py` should start it too, but that hasn't been tested.

## The setup I use

- **Webcam:** Razer Kiyo Pro.
- **Card tray:** [Card Slinger 3.0](https://makerworld.com/en/models/739233-card-slinger-3-0-for-easily-scanning-mtg-cards#profileId-676582), a free 3D-printable model by [Card Slinger](https://makerworld.com/en/@i86o) on MakerWorld. You toss cards in and it guides each one to the same spot, which goes well with **Rapid scan**. The designer says to print it in white or transparent filament so enough light gets in.

You don't need either one: any webcam that can read the small print works, and you can hold cards by hand. The Card Slinger's own stand is made for a phone, so you may need another way to hold a webcam above it. It isn't part of this project and has its own terms: it's free to print for yourself, but not to sell.

## Download it

1. On this GitHub page, click the green **Code** button, then **Download ZIP**.
2. Right-click the ZIP file and choose **Extract All**. Don't start the scanner from inside the ZIP.

To update later, download it again and copy the new files over the old ones. Your cards and settings are in the `data` folder, which isn't part of the download, so they stay as they are.

## Start it

1. Double-click **Start Scanner.bat**. A black window opens (leave it open while you scan) and the scanner opens in your browser at http://localhost:8765.
2. The first start downloads TCGplayer's card lists for Pokémon (about 60,000 cards), Digimon (about 9,700) and One Piece (about 7,700), which takes a minute or more. After that it starts right away and only downloads new sets.
3. Allow camera access when the browser asks. Use Chrome or Edge.

To stop the scanner, close the black window. To restart it (for example after an update), double-click **Start Scanner.bat** again: the new window takes over from the one already running, which then says you can close it.

## Connect your Google Sheet (one time, about 3 minutes)

Click **Settings** in the scanner and follow the four steps. In short:

1. In your Google Sheet: **Extensions → Apps Script**.
2. Click **Copy connector script** in the scanner and paste it over the sample code in Apps Script.
3. **Deploy → New deployment → Web app**, with *Execute as: Me* and *Who has access: Anyone*. Authorize it. Google shows an "unverified app" warning because it's your own script, so click **Advanced → Go to …**.
4. Paste the **Web app URL** into the scanner and click **Save & test**.

Rows go to a tab called **Card Collection**, which the script creates with these columns:
Date Added, Box, Box ID, Game, Card Name, Set, Set Code, Card #, Rarity, Printing, Condition, Language, Color Identity, Card Type, Subtype, Mana Value, Quantity, Price (USD), Total (USD), Price When Added, Price Updated, TCGplayer Link, TCGplayer Product ID. Total is a formula (Quantity × Price), so it updates if you change either one in the sheet.

### Updating the connector

When the scanner shows **Google Sheet: update connector**, the scanner has a newer connector script than your sheet. Updating takes a minute, and the URL stays the same:

1. In the scanner, **Settings → Copy connector script**.
2. In your sheet, **Extensions → Apps Script**: select all the old code, paste over it, and save.
3. **Deploy → Manage deployments**, click the pencil (Edit), set **Version** to **New version**, and click **Deploy**.
4. Back in the scanner, click **Save & test**.

Version 4 added price updates, with the columns Price When Added (filled with the price each card has now) and Price Updated. Version 3 added Box, Box ID, Color Identity, Card Type, Subtype and Mana Value. Version 2 added Quantity and Total. An older sheet gets the missing columns inserted in the right place: the new card-detail and box columns stay blank for cards already in it, and those cards count as 1 each. Your other columns and any extra columns you added stay as they are. Until you update, the newest columns are saved only in `collection.csv`, not in the sheet, and **Update prices** asks you to update first.

The connector script contains a private key that matches your scanner, so even though the web app is set to "Anyone", only your scanner can use it to read your cards, add rows or change prices. Don't share the script from your sheet, because it has the key in it.

Every card is also saved to `data/collection.csv`, which opens in Excel, so nothing is lost if the Sheet connection fails. It has the same columns, with Total written as a number. A `collection.csv` from an older version is upgraded automatically the first time you add a card: the new columns are added (existing cards count as 1 and have blank box and card-detail columns), and the old file is kept as `collection-backup-<date>.csv`. Close the file in Excel before adding cards; Excel locks it.

## Updating prices

Click **Update prices** at the top of the scanner. It reads the cards in your Google Sheet, gets today's price for each one, and shows what would change: every card with its old and new price, biggest change first, and what your whole collection is worth before and after. Nothing is written until you click **Update … prices**.

- The new price is TCGplayer's Market Price times your percentage for the card's condition, the same as when you add a card. New prices come out once a day, so updating more often than that changes nothing.
- **Untick a card to keep its price**, for example one you typed yourself. The scanner can't tell those apart from its own prices. A price that is a formula in your sheet is never changed.
- **Price When Added** keeps the first price, so you can see how a card has done since you added it. **Price Updated** is the day the price last changed.
- It goes by what is in the sheet, so you can sort it, edit it and delete rows. A row that changes between the preview and the update is left alone, and the scanner tells you.
- Cards without a price at TCGplayer that day keep the one they have. So do cards without a TCGplayer Product ID, for example rows you typed in yourself.
- Cards in another language start out unticked, because the price is for the English card. Japanese Pokémon cards have prices of their own.
- `collection.csv` gets the same new prices. If no Google Sheet is connected, only that file is updated. The version from before the last update is kept as `collection-before-price-update.csv`.

## Selling on Mana Pool

[Mana Pool](https://manapool.com) is a marketplace for Magic cards. Click **Export for Mana Pool** at the top of the scanner to turn the Magic cards in your sheet into a file that its seller import can read. Your sheet can't be uploaded as it is: Mana Pool goes by TCGplayer's *SKU*, a number for one card in one printing, condition and language, and the **TCGplayer Product ID** in your sheet only stands for the card. The scanner looks up the right number for each one.

1. Choose a **box** (or all of them) and how to price the cards, then check the list. Untick what you don't want to sell.
2. Click **Save file**. It goes to your Downloads folder.
3. Upload it at [manapool.com/seller/inventory/import](https://manapool.com/seller/inventory/import), signed in to your seller account. For your first time, tick only a few cards and check how they arrive.

Nothing is for sale until you upload the file yourself. The scanner has no access to your Mana Pool account and changes nothing in your sheet.

**Price.** Each card gets its own price, and the file holds exactly what the **List it at** column shows:

- **Your saved price** is the price in your sheet. Run **Update prices** first if it's old.
- **Lowest on Mana Pool** is the lowest price there right now for the same printing and language, in the same condition or better. If nobody else sells the card, your saved price is used.
- **Percent of it** makes every price higher or lower, and **Never below** sets your lowest price. Mana Pool doesn't allow less than $0.15.
- You can type another price for any card. Empty the field to go back.
- Cards that need a look start out unticked: no saved price, a card in another language (your price may be the English card's), or a lowest price that is less than half of yours.
- Rows of the same card in the same condition become one listing. If you saved them at different prices, the highest counts.

**Shipping** isn't in the file. Mana Pool sets the same rates for all sellers and adds them to the buyer's order; see its [shipping rates](https://manapool.com/shipping-rates). Large orders ship free for the buyer ($60 or more in December 2026), so leave room in your prices for that postage.

**Good to know**

- If you've listed any of the cards there before, choose to *update* your listings when you import. *Adding* counts the same cards twice.
- Cards you sell don't leave your sheet by themselves. Delete the row or lower its quantity before the next export.
- Cards the scanner can't match are named under the list, with the reason. Rows you typed yourself need the card's name, **Set Code** and **Card #**, or its TCGplayer Product ID.

## Storage boxes and box IDs

Under the camera, **Put cards in** chooses the box that new cards go into. Click **Manage boxes** to add, rename, reorder or delete boxes. Names can be anything up to 24 characters ("A", "Binder 2", "Commander Staples").

- Each card added while a box is selected gets that box's next number: box **A** gives **A0001**, **A0002**, and so on. The bar under the camera and the confirm screen show the ID the next card will get.
- **Each copy gets its own number.** Adding a card with quantity 16 takes 16 numbers, so the row's Box ID is a range like **A0141–A0156**, and the next card is A0157. The number always matches the card's place in the box.
- A box name that ends in a digit gets a dash, so its IDs stay readable: box **7** gives **7-0001**.
- **Next number** in Manage boxes sets where a box continues, for example when you already have 300 cards in box A, or when you take cards out and want to reuse numbers. A new box can start at any number.
- Choose **No box** to add cards without a box ID.
- Renaming a box or changing its next number affects only cards added afterwards. IDs already in your sheet don't change. If you delete a box and later add one with the same name, set its next number so IDs don't repeat.
- Boxes are saved in `data/boxes.json`. If that file is ever damaged, the scanner refuses to add cards to a box instead of starting the numbers over.

## Deck-building columns

The scanner fills these in from the matched card, and you can edit them on the confirm screen before adding:

| Column | Magic | Pokémon | Digimon | One Piece |
|---|---|---|---|---|
| **Color Identity** | Letters in WUBRG order: W white, U blue, B black, R red, G green; **C** for colorless. Atraxa is `WUBG`. Commander color identity counts mana symbols in the rules text too. | The Pokémon's type (Fire, Water, Lightning…). Basic Energy gets its energy type. Blank for Trainers. | The card's color or colors: `Red`, `Red/Black` | The card's color or colors: `Green`, `Red/Black` |
| **Card Type** | Everything before the dash on the type line: `Creature`, `Legendary Creature`, `Instant`, `Basic Land`… | `Pokémon`, `Trainer` or `Energy` | `Digimon`, `Digi-Egg`, `Tamer` or `Option` | `Leader`, `Character`, `Event` or `Stage` |
| **Subtype** | Everything after the dash: `Human Rogue`, `Equipment`, `Saga`… | Stage (`Basic`, `Stage 1`, `Stage 2`…), Trainer kind (`Supporter`, `Item`, `Stadium`, `Pokémon Tool`), or Energy kind (`Basic`, `Special`) | Level, form, attribute and type: `Lv.4 · Champion · Data · Ankylosaur` | Types and attribute: `Straw Hat Crew/Supernovas · Slash` |
| **Mana Value** | Converted mana cost as a number (Lands are 0). | Blank | Play cost | Cost (blank for Leaders) |

Digimon and One Piece details come from TCGplayer's listing, so a mistake there shows up here too. Double-faced and adventure Magic cards list both halves with ` // `, for example `Creature // Instant` and `Giant // Adventure` for Bonecrusher Giant.

**Finding cards for a deck:** in Google Sheets, click any cell in the table and choose **Data → Create a filter**. Then use the filter arrows. For example, Card Type *contains* `Creature`, Color Identity *contains* `G`, and Mana Value *less than or equal to* `3`. Box ID tells you where each card is. To find every card that fits a Commander deck's colors, open the Color Identity filter, choose **Filter by condition → Custom formula is**, and enter `=REGEXMATCH(M2, "^(C|[BG]+)$")` for a black-green deck: it keeps black, green, black-green and colorless cards. Use your deck's letters in place of `BG`, and your sheet's Color Identity column letter in place of `M` (it's M in a new sheet).

## Scanning

The buttons above the camera choose how you scan:

- **One at a time**: scan a card, check it, add it, then scan the next one.
- **Rapid scan**: drop a whole stack into a tray and let the scanner photograph every card. Nothing is recorded yet.
- **Review**: go through the photographed cards, check the match, and record them.

### One at a time

1. Pick the game, or **Auto-detect**, and the box the cards go into (or **No box**). When you're scanning a stack of one game, pick that game: it's faster (about a second for Digimon and One Piece, two or so on Auto-detect) and can't mix games up.
2. Hold the card inside the white outline so it fills it. Wait until the **sharpness bar** in the corner of the camera view turns green, then press **Space** (or click **Scan card**). The scanner grabs several frames over about half a second and keeps the sharpest.
3. Check the confirm screen. The top match is selected. If it's the wrong printing, click the right one in the row of matches and compare its picture with your scan. If nothing matched, type the name (and number or set code if you can) and click **Search**.
4. Set **Printing** (Normal / Holofoil / Reverse Holofoil / Foil), **Condition** and **Language**. The price follows the condition (see below). Condition is remembered between cards.
5. **Have several copies?** Type the number on your keyboard (for example `1` `6`). It goes straight into **Quantity**, **Total** shows quantity × price, and the box ID becomes a range. Quantity goes back to 1 for the next card.
6. Press **Enter** (or click **Add to sheet**). Press **Esc** to skip a card.

**Scan a photo…** works too, for example with a photo from your phone.

### Rapid scan

Rapid scan photographs every card by itself. There is nothing to click: opening the **Rapid scan** tab starts it.

1. Set **Zoom** or **Outline size** so that a card fills the outline at a distance where your camera is sharp (the sharpness bar is green).
2. Set what applies to the first cards: the **box**, the **condition**, and **Non-foil** or **Foil**.
3. Hold a card so it fills the outline, or drop cards onto a tray under the camera. The outline turns green and you hear a beep: that card is done, go on to the next one. The card doesn't have to lie still or be perfectly straight, it can be upside down, and your fingers may be in the picture as long as they don't cover the name or the number.
4. When you're done, click **Review pictures**.

If you keep a card in place for about a second after the beep, the scanner goes on looking and keeps the sharpest picture. If a card was photographed a little beside the outline and you push it into place, the better placed picture replaces the first one.

Each picture keeps the box, condition and foil setting that were selected when it was taken, so change them whenever the next cards are different.

| Key | What it does |
|---|---|
| **Space** | Take a picture yourself. While paused: go on |
| **F** | Switch between foil and non-foil |
| **1** to **5** | Condition, from Near Mint (1) to Damaged (5) |
| **L** | Apply the current box, condition and foil setting to the last picture, if you forgot to change them first |
| **Backspace** | Delete the last picture |
| **Esc** | Pause |

- A low double beep means the picture is blurry. It's saved and marked, but you may want to delete it and scan that card again. A blurry camera also makes the beep come later (about half a second), because the scanner waits for it to focus.
- No beep at all after opening the page? Browsers keep a page silent until you click it once.
- Two copies of the same card in a row are both photographed. The second is marked **same as last?** so you can check in Review that one card wasn't photographed twice. When you hold cards by hand, take the first copy out of the outline before you show the second.
- If the scanner takes a picture when there is no card (this can happen with a patterned tray or something card-shaped in the background), click **No card here now**. It deletes that picture and remembers what the empty view looks like.
- Keep the scanner's browser window visible. Browsers slow down pages that are hidden or minimized, and cards would be missed.
- If your camera shows a **Focus** slider, untick **Auto** and set it once, so it doesn't refocus on every card.

### Review

The scanner reads each picture and suggests the card, with the box, condition and printing you chose already filled in. Check it, change anything you need to, and press **Enter**. The card is recorded, and the next one opens. The next few pictures are read ahead of time, so there is little waiting.

- **Esc** skips a picture for now, **←** and **→** move between pictures, and **Del** discards one without recording it. Typing a number sets the quantity.
- **Box numbers are given out in the order you add cards here**, not the order you photographed them. If the last card you scanned should get the first number, set **Start with** to **last card scanned**.
- **Put this card in** changes the box for the open picture. **Use for all waiting** puts every waiting picture in that box.
- Foil picks the card's first foil printing. Some cards have several (such as Holofoil and Reverse Holofoil), and a note tells you to check which one you have.
- You can stop at any time. Waiting pictures are kept in `data/scans`, even if you close the scanner or restart the computer. A picture is deleted once its card is recorded or discarded.

### Digimon and One Piece cards

- The scanner finds these cards by the **code** printed on them, such as `BT14-011` or `OP01-019`, and uses the name as a second check. The code is tiny, so keep the bottom of the card sharp and free of glare.
- **All versions of a card share one code.** The normal card, the alternate art, the manga art and the pre-release stamp are separate TCGplayer listings, often with very different prices. The scanner compares your scan with TCGplayer's picture of every version and puts the one that looks most like it first, marked **Best match**. Glance at the picture before you add the card, especially an expensive one.
- **Looks alike** marks versions the scanner can't tell apart, with the original printing first. Some reprints and foil versions have exactly the same picture. A small stamp can also be lost in glare or blur. Check your card for a stamp or a foil pattern, then click yours.
- If the code can't be read, the scanner compares your scan with the pictures of all the matches, which usually finds the right card from its name alone. If a note says none of them look much like your scan, the card probably isn't in the list: search for it.
- A few listings have no picture. The scanner tells you when one of the versions couldn't be compared.
- TCGplayer lists each version as either foil or non-foil, never both. If you scanned a card as foil and the selected version only comes as non-foil, a note tells you to check the other versions.
- The lists hold TCGplayer's English cards. A Japanese card has the same code, so it can match, but the price shown is for the English card. Change **Language** and the price before you add it.
- One Piece **DON!! cards** have no code. Search for `DON!!` by name and pick yours from the pictures.
- In the search box you can type a name, a code, or a name with a version, such as `luffy manga`.

### Getting good reads
- Bright, even light from the front, with no glare on the name or on the bottom edge of the card. Sleeves and top-loaders cause glare, so tilt them slightly.
- **Blurry up close?** Most webcams can't focus on something a few inches away. Hold the card farther back, where the camera is sharp, and turn up **Zoom** until it fills the outline. You can also make **Outline size** smaller: the scan is the same, only the view on the screen differs. If your webcam lets the browser control its focus, a **Focus** slider appears too: untick **Auto** and slide it toward "near" until the bar is green. These settings are remembered for each camera.
- **Zoom** works with every webcam: use the slider, the **−** and **+** buttons or the **-** and **+** keys. If your webcam has its own zoom, the scanner uses that first, and your browser may ask once whether the page may use and move your camera: click **Allow**. For the rest, the scanner enlarges the middle of the picture. That adds no detail, so with a 1080p webcam keep it around 1.5×. Past 2×, small print such as the card number is often unreadable.
- **Dark picture?** Tick **Low light**. If your webcam lets the browser set its exposure, the scanner uses a longer exposure, which shows more detail. For the rest it brightens the picture, which makes cards easier to see but adds no detail. Drag the slider next to it to make the picture brighter or darker. If the light in the room changes a lot, untick and tick it again. The setting is remembered for each camera. A lamp next to the camera still helps most.
- If the bar stays red or yellow, the scan is flagged on the confirm screen. A blurry scan only uses names it reads almost exactly, so it may show no match instead of a wrong one. Rescan, or use the search box.
- The scanner asks for the camera's highest resolution (shown under the camera view). A 1080p webcam reads the small card numbers much more reliably than a 720p one.
- On Pokémon and Magic cards the scanner reads the **card name** (top) and the **set code and card number** (bottom corners). On older Magic cards with no set code at the bottom, it finds the card by name and you choose the printing from the pictures. You can also type the set code (like `M10`) in the search box.
- If the number can't be read, the scanner compares your scan with the pictures of the printings that are left and puts the one that looks most like it first. Printings with the same picture are marked **Looks alike**: check the set symbol and pick yours.
- Cards can be upside down. The scanner turns the picture the right way up before it reads it.
- **Magic cards with another name printed on them**, such as *Master Emerald Shrine* (Command Tower), are found by that name, both when you scan and when you search. The printed name is shown in quotes under the real one, and your sheet gets the real name, because that's what TCGplayer uses. The list of these names is downloaded once a day.
- **Magic names with art behind them, and full-art lands with the name in the middle**, work too. These take a few seconds longer, because the scanner cleans up the name bar and reads it again. If the name still isn't clear, it compares your scan with the pictures of every card it could be. Good light helps most here. If one doesn't match, type its name in the search box.

## Where the data comes from

- **Prices:** TCGplayer Market Price, from TCGplayer's own data, mirrored daily by [tcgcsv.com](https://tcgcsv.com). TCGplayer no longer gives out new API keys, so this mirror is how a personal tool can get their prices. Market Price is one price per printing and mostly reflects Near Mint sales, because the free data has no separate price for each condition.
- **Price by condition:** for other conditions the scanner fills in a percentage of the Market Price. The defaults are Lightly Played 85%, Moderately Played 70%, Heavily Played 50% and Damaged 30%. These are estimates: change them under **Settings → Price by condition**. The note under the price shows the math, and you can still type any price before adding the card. The sheet's price column holds the price you add, until you use **Update prices**. Sheets made before this change call that column "Market Price (USD)"; you can rename the header to "Price (USD)".
- **Pokémon, Digimon and One Piece card lists:** TCGplayer's catalog via tcgcsv.com. Pokémon has English and Japanese cards, the other two English only.
- **Magic card lookup:** [Scryfall](https://scryfall.com) (free), which links every card to its TCGplayer product.
- **Mana Pool export:** Mana Pool's public catalog. The scanner sends it card numbers only (TCGplayer's or Scryfall's), not your prices or quantities.
- **Text reading:** [Tesseract.js](https://tesseract.projectnaptha.com/), which runs in your browser. The scanner doesn't send card images anywhere: to compare versions, it downloads TCGplayer's and Scryfall's pictures and does the comparing on your computer. Rapid-scan pictures are saved in `data/scans` until you review them, so if the scanner's folder is inside OneDrive (or another synced folder), OneDrive uploads them to your account like any other file.

## Troubleshooting

| Problem | Fix |
|---|---|
| "Camera access was blocked" | Click the camera icon in the address bar, allow, reload. Make sure the address is `http://localhost:8765`. |
| Wrong camera | Pick your webcam in the dropdown next to the game buttons. |
| Scan is blurry, or the top of the card is cut off | Hold the card farther back and turn up **Zoom** until the whole card fills the outline and the sharpness bar is green. |
| Rapid scan doesn't photograph a card | The card has to fill the outline: its edges should be close to the white line on at least two sides. Move it closer or farther, or change **Zoom** or **Outline size**. More light or the **Low light** setting helps too, and so does a background in a different color than the card's border. **Space** always takes the picture. |
| Rapid scan says "Hold the card still for a moment" | It sees a card that is moving too fast for a sharp picture. |
| A card isn't found, or a Magic card shows the wrong set | The scanner reads the name and the small print at the bottom of the card. If that isn't clear, it takes a closer look, which takes about a second longer. If it still doesn't match, type the name in the search box. The small print needs a sharp picture and enough light, so clean the lens, add a lamp, or move the card closer. |
| Magic cards sometimes take a few seconds, or the black window says "Scryfall asked for a break" | Scryfall, the free Magic card database, allows 2 searches a second. The scanner keeps to that and remembers each card for a day. If Scryfall is busy, it waits 30 seconds and tries again by itself. |
| Rapid scan photographs a card twice | Delete the extra with **Backspace** or **×**, or discard it in Review. This happens when the card leaves the outline and comes back. |
| "Pictures aren't being saved" | Usually the black scanner window was closed. Start the scanner again and leave the page open: the pictures are kept and saved as soon as it's running. |
| A Digimon or One Piece card shows the wrong version or price | Click the version that looks like yours in the row of matches. Glare, blur and foil shine can hide the small stamps that set some versions apart, so rescan with softer light if it happens often. |
| "The pictures didn't load" | The scanner waits about 5 seconds for the pictures of the versions. Check your internet connection, and pick the version yourself for now. |
| Matches are wrong or empty | Improve the lighting and check the sharpness bar, or use the search box. Hover over the grey "read …" text above the matches to see exactly what the scanner read and the scan's sharpness score. |
| "Google Sheet failed" | Open Settings and click **Save & test**. If you edited the script, redeploy it with **Manage deployments → Edit → New version**. The card is still saved in `data/collection.csv`. |
| "Google Sheet: update connector" | Your sheet's connector script is older than the scanner. See **Updating the connector** above. |
| "collection.csv is open in another program" | Close it in Excel, then click **Add to sheet** again. No box numbers are used up by the failed add. If it happened while updating prices, your Google Sheet has the new prices and only the file still has the old ones. |
| Update prices or Export for Mana Pool says "The card lists are still loading" | The scanner was just started. Try again in a minute. |
| Export for Mana Pool says "Mana Pool's card list can't be reached" | Check your internet connection. If it works, Mana Pool may be busy: try again in a few minutes. |
| "data/boxes.json can't be read" | The box list file is damaged. Restore it from a backup, or fix it in a text editor. It looks like `{"current": "A", "boxes": [{"name": "A", "next": 141}]}`. |
| Box numbers are off (for example after removing cards) | **Manage boxes** → change the box's **Next number**. |
| Banner: "The scanner program running in the background is an older version than this page" (or a new feature says "not found") | A scanner window from before an update is still open. Close every black "TCG Card Scanner" window, then double-click **Start Scanner.bat** again. |
| The black window says "An older copy of the scanner is still running" | Same fix: close every "TCG Card Scanner" window, then start it again. |
| Port 8765 is in use by another program | Close that program, or set the environment variable `TCG_SCANNER_PORT` to another number before starting. |

## Files

- `server.py`: the local server (Python standard library only, nothing to install)
- `static/`: the scanner page (`watch.js` decides when Rapid scan takes a picture, `versions.js` compares card versions)
- `google-apps-script/Code.gs`: the Google Sheets connector (the scanner fills in your private key when you copy it)
- `data/`: your settings, `collection.csv`, `boxes.json` (your boxes and their next numbers), `scans/` (rapid-scan pictures waiting for review), and cached card lists (safe to delete the cache files `pokemon_index.json`, `digimon_index.json`, `onepiece_index.json`, `mtg_*.json`; they re-download)

**Keep the `data` folder to yourself.** It holds your collection, your card pictures, your sheet's link and the private key that lets the scanner read and change it. The `.gitignore` file keeps it out of Git, but not out of a ZIP file you make or files you upload by hand.

## Good to know

This is a hobby project. It isn't affiliated with or endorsed by TCGplayer, Mana Pool, tcgcsv.com, Scryfall, Wizards of the Coast, The Pokémon Company, Nintendo, Bandai or Google. Card names and pictures belong to their owners, and none are included here: the scanner downloads them when you use it. Prices are estimates, so check them before you buy, sell or trade.

## License

This project is open source under the [MIT License](LICENSE). You can use it, change it and share it, also in your own projects, as long as you keep the license text with it. It comes without any warranty.
