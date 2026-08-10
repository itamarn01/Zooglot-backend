# חיבור יומן Google — הגדרה חד-פעמית

> העותק המחייב של ההוראות. ה-README בשורש הפרויקט אינו מנוהל ב-git, לכן המדריך
> נמצא כאן — לצד הקוד שהוא מתאר.

## Google Cloud Console

פעם אחת, ב-[console.cloud.google.com](https://console.cloud.google.com):

1. **פרויקט** — למעלה משמאל, בורר הפרויקטים → *New Project* → שם: `Zooglot` →
   *Create*. ודאו שהוא הפרויקט הנבחר בכל השלבים הבאים.
2. **הפעלת ה-API** — בחיפוש למעלה: `Google Calendar API` → *Enable*.
3. **מסך ההסכמה** — *APIs & Services → OAuth consent screen*:
   - סוג: **External** (חשבונות Gmail רגילים; Internal קיים רק ל-Workspace)
   - App name: `Zooglot.DB` · User support email + Developer email: המייל שלכם
   - *Scopes* → *Add or remove scopes* → סמנו `.../auth/calendar.events`
     (וגם `openid` ו-`email` אם מוצעים)
   - *Test users* → הוסיפו את **שלושת המיילים של הצוות**. במצב Testing רק הם
     יכולים להתחבר, וה-refresh token פג כל 7 ימים — לכן בסוף לחצו
     **Publish app**. אין צורך ב-verification כל עוד לא מבקשים scope רגיש יותר.
4. **Credentials** — *APIs & Services → Credentials → Create credentials →
   OAuth client ID*:
   - Application type: **Web application** · Name: `Zooglot backend`
   - **Authorized redirect URIs** → *ADD URI* → בדיוק:
     `https://zooglot-backend.up.railway.app/api/calendar/oauth/callback`
     (ולפיתוח מקומי גם `http://localhost:4000/api/calendar/oauth/callback`)
   - *Create* → העתיקו **Client ID** ו-**Client secret**.

## משתני סביבה (Railway)

```
GOOGLE_CLIENT_ID=...
GOOGLE_CLIENT_SECRET=...
GOOGLE_REDIRECT_URI=https://zooglot-backend.up.railway.app/api/calendar/oauth/callback
```

## `redirect_uri_mismatch`

Google משווה את הכתובת **תו-בתו** — ולעולם לא מגלה מה הוא קיבל. לכן:

**המערכת מציגה עכשיו את הכתובת שהיא באמת שולחת**, ב*הגדרות → Google Calendar*,
מתחת לכפתור החיבור. משווים אותה למה שרשום ב-Console ומדביקים.

הסיבה הנפוצה: **`GOOGLE_REDIRECT_URI` לא הוגדר ב-Railway.** ברירת המחדל הישנה
הייתה `http://localhost:$PORT/...`, ו-Railway קובע את `PORT` בעצמו — כך שנשלחה
כתובת עם פורט שאף אחד לא רשם ב-Console. היום ברירת המחדל נגזרת מהדומיין הציבורי
של הפריסה (`RAILWAY_PUBLIC_DOMAIN`), ורווח או `/` מיותר בסוף נחתכים אוטומטית.

## `Cannot GET /` בסוף התהליך

הכתובת שאליה חוזרים אחרי מסך ההסכמה הייתה **יחסית**, ולכן נחתה על שרת ה-API —
שמגיש API ולא דפים. היום הקולבק חוזר לאפליקציה עצמה: הוא זוכר מאיזה עמוד התחיל
התהליך, ו-`FRONTEND_URL` (אם הוגדר) גובר. אין צורך בהגדרה נוספת.

## חיבור

*הגדרות → יומן Google → חיבור*.

**ליומן משותף אחד (מומלץ ללהקה):** התחברו עם החשבון שבבעלותו היומן — למשל
`kolotmusic@gmail.com` — והשאירו את היעד על `primary`. כל מי שהיומן כבר משותף
איתו יראה את האירועים מיד, בלי לחבר שום דבר בעצמו. זו הדרך הפשוטה ביותר, והיא
גם מבטיחה **אירוע אחד** לכל חתונה.

**לחלופין** אפשר להתחבר עם חשבון אישי ולהצביע על יומן אחר: בשדה *"היומן שאליו
נכתבים האירועים"* מדביקים את כתובת היומן (למשל `kolotmusic@gmail.com`), ובלבד
שלחשבון המחובר יש בו **הרשאת עריכה** (ביומן: *הגדרות ושיתוף → שיתוף עם אנשים
מסוימים → "עריכת אירועים"*). החלפת יעד **מעבירה** את האירועים הקיימים, ולא
משאירה עותק ביומן הישן.

> אם כמה אנשים יחברו חשבונות שונים שכולם מצביעים על אותו יומן משותף — אותה
> חתונה תיכתב פעמיים. חיבור אחד ליומן המשותף הוא מה שרוצים.

## מה נכתב ליומן

| מצב הליד | ביומן |
| --- | --- |
| צינור ראשי + תאריך | אירוע **אפור** (Graphite) — תאריך מוחזק, עוד לא סגור |
| WON + תאריך | אירוע **ירוק** (Basil) |
| LOST / בלי תאריך / נמחק / מוזג | האירוע **יורד** מהיומן |

הסנכרון אוטומטי: שינוי שם, תאריך, מיקום, איש קשר, טלפון או סטטוס מעדכן את
האירוע מיד. שינויים שהיומן לא רואה (מחיר, הערה) לא עולים קריאה ל-Google.

הסנכרון רץ **אחרי** התשובה ללקוח, כדי ש-Google איטי או תקול לא יאט שמירה של ליד
ולא יכשיל אותה.
