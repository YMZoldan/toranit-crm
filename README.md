# תורניט – מערכת תמיכה מרחוק (שלב 1: חיבור חד-פעמי)

| כתובת | מה יש שם |
|---|---|
| `https://support.toranit.co.il` | הדף שהלקוח נכנס אליו ומקליד בו קוד |
| `https://support.toranit.co.il/admin` | דף הטכנאי ליצירת קודים |
| `https://remote.toranit.co.il` | MeshCentral: לוח הבקרה שממנו שולטים במחשבים |

## 1. שרת ב-Kamatera
- מערכת הפעלה: Ubuntu 24.04
- מעבד וזיכרון: 2 vCPU (Type B), ‏2GB RAM, ‏30GB SSD
- מיקום: Israel (Rosh HaAyin)
- כתובת IP ציבורית אחת

## 2. רשומות DNS בוואנגוס
יוצרים שתי רשומות A שמצביעות ל-IP של השרת:
```
support   A   <IP של השרת>
remote    A   <IP של השרת>
```
לפני שממשיכים, מוודאים שהרשומות עובדות: `ping support.toranit.co.il`

## 3. התקנת Docker וחומת אש
```bash
apt update && apt -y upgrade
curl -fsSL https://get.docker.com | sh
ufw allow 22/tcp && ufw allow 80/tcp && ufw allow 443/tcp && ufw --force enable
```

## 4. העלאת הקבצים והפעלה
```bash
mkdir -p /opt/toranit-support && cd /opt/toranit-support
# מעלים לכאן את תוכן ה-ZIP (WinSCP או scp)
cp .env.example .env && nano .env     # ממלאים סיסמאות
docker compose up -d --build
docker compose logs -f meshcentral    # מחכים לשורה "Server has no users"
```
אם בחרתם דומיין שונה מ-remote.toranit.co.il, צריך לעדכן אותו גם ב-`meshcentral/config.json` (בשדות `cert` ו-`certUrl`).

## 5. משתמשים ב-MeshCentral
1. נכנסים ל-`https://remote.toranit.co.il`. **המשתמש הראשון שנוצר הופך למנהל המערכת**, ולכן יוצרים אותו מיד.
2. יוצרים משתמש נוסף בשם `portal`, עם הסיסמה שהוגדרה ב-`MESH_PASS` בקובץ `.env`. בקבוצות המכשירים נותנים לו רק את ההרשאות שהוא צריך.

## 6. קבוצות מכשירים
יוצרים שתי קבוצות מסוג "Manage using a software agent", עם השמות שמופיעים בקובץ `.env`:
- `חיבור חד-פעמי`
- `חד-פעמי עם שרידות`

**בשתי הקבוצות:** נכנסים ל-Edit, ‏User Consent, ומסמנים "Prompt for consent" עבור Desktop, ‏Terminal ו-Files. ככה הלקוח תמיד מתבקש לאשר את החיבור.

מוסיפים את המשתמש `portal` לשתי הקבוצות.

## 7. בדיקה
1. נכנסים ל-`/admin`, יוצרים קוד ופותחים את `support.toranit.co.il` ממחשב בדיקה.
2. מקלידים את הקוד, מריצים את הקובץ שירד, והמחשב אמור להופיע ב-MeshCentral.

## סיום חיבור עם שרידות
ב-MeshCentral פותחים את המכשיר, ובוחרים Actions ואז Uninstall Agent. הסוכן נמחק מהמחשב של הלקוח.

## לוגו
מניחים את הקבצים בתיקייה `branding/`. הפירוט נמצא ב-`branding/README.md`.
