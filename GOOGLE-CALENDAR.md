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

ה-redirect URI חייב להיות **זהה תו-בתו** לזה שרשום ב-Console. אי-התאמה מחזירה
`redirect_uri_mismatch`, וזו הטעות הנפוצה היחידה בהגדרה הזו.

## חיבור

במערכת: *הגדרות → יומן Google → חיבור*. כל אחד מהצוות מחבר את היומן שלו בנפרד,
והאירועים נכתבים לכל היומנים המחוברים — כל חיבור מקבל את האירוע שלו, כך שתוקן
פג של אדם אחד לא עוצר את השאר.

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
