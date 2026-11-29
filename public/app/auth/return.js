// The "Return to Shadoku" page (return.html beside this file): reads ?code= or ?error= and points the button at the app.
// The button is an Android intent: link for the package net.shadoku.app with this very address, so the app's App Link filter
// receives it even when Chrome did not hand the redirect over by itself (a Custom Tab does not follow its own site's links
// out). The app reads `code` (or `error`) from it and trades the code at POST /api/app/auth/github with its PKCE verifier.
// The words are here, in the site's 23 languages, because this page is not part of the React app (src/locales are bundled
// into it); the language is the one the site was last shown in, else the browser's.
(function () {
  var W = {
    en: ["You are signed in", "Tap the button to go back to the app.", "The sign-in did not finish", "Go back to the app and try again.", "Return to Shadoku", "This page hands a sign-in to the Shadoku app on Android. Open it on the phone where you started."],
    "pt-PT": ["Sessão iniciada", "Toca no botão para voltares à aplicação.", "O início de sessão não terminou", "Volta à aplicação e tenta outra vez.", "Voltar ao Shadoku", "Esta página entrega um início de sessão à aplicação Shadoku para Android. Abre-a no telemóvel onde começaste."],
    es: ["Has iniciado sesión", "Toca el botón para volver a la aplicación.", "El inicio de sesión no terminó", "Vuelve a la aplicación e inténtalo de nuevo.", "Volver a Shadoku", "Esta página entrega un inicio de sesión a la aplicación Shadoku para Android. Ábrela en el móvil donde empezaste."],
    ca: ["Has iniciat la sessió", "Toca el botó per tornar a l'aplicació.", "L'inici de sessió no s'ha completat", "Torna a l'aplicació i prova-ho de nou.", "Torna a Shadoku", "Aquesta pàgina lliura un inici de sessió a l'aplicació Shadoku per a Android. Obre-la al mòbil on has començat."],
    fr: ["Connexion réussie", "Touchez le bouton pour revenir à l'application.", "La connexion n'a pas abouti", "Revenez à l'application et réessayez.", "Retour à Shadoku", "Cette page transmet une connexion à l'application Shadoku sur Android. Ouvrez-la sur le téléphone où vous avez commencé."],
    de: ["Du bist angemeldet", "Tippe auf die Schaltfläche, um zur App zurückzukehren.", "Die Anmeldung wurde nicht abgeschlossen", "Kehre zur App zurück und versuche es noch einmal.", "Zurück zu Shadoku", "Diese Seite übergibt eine Anmeldung an die Shadoku-App für Android. Öffne sie auf dem Handy, auf dem du angefangen hast."],
    it: ["Accesso effettuato", "Tocca il pulsante per tornare all'app.", "L'accesso non è stato completato", "Torna all'app e riprova.", "Torna a Shadoku", "Questa pagina passa un accesso all'app Shadoku per Android. Aprila sul telefono su cui hai iniziato."],
    nl: ["Je bent ingelogd", "Tik op de knop om terug te gaan naar de app.", "Het inloggen is niet afgerond", "Ga terug naar de app en probeer het opnieuw.", "Terug naar Shadoku", "Deze pagina geeft een login door aan de Shadoku-app voor Android. Open hem op de telefoon waarop je begon."],
    pl: ["Zalogowano", "Dotknij przycisku, aby wrócić do aplikacji.", "Logowanie nie zostało ukończone", "Wróć do aplikacji i spróbuj ponownie.", "Wróć do Shadoku", "Ta strona przekazuje logowanie do aplikacji Shadoku na Androida. Otwórz ją na telefonie, na którym rozpoczęto logowanie."],
    ru: ["Вы вошли", "Нажмите кнопку, чтобы вернуться в приложение.", "Вход не завершён", "Вернитесь в приложение и попробуйте ещё раз.", "Вернуться в Shadoku", "Эта страница передаёт вход в приложение Shadoku для Android. Откройте её на телефоне, на котором начинали вход."],
    uk: ["Ви увійшли", "Натисніть кнопку, щоб повернутися до застосунку.", "Вхід не завершено", "Поверніться до застосунку й спробуйте ще раз.", "Повернутися до Shadoku", "Ця сторінка передає вхід у застосунок Shadoku для Android. Відкрийте її на телефоні, на якому почали вхід."],
    cs: ["Jste přihlášeni", "Klepnutím na tlačítko se vrátíte do aplikace.", "Přihlášení nebylo dokončeno", "Vraťte se do aplikace a zkuste to znovu.", "Zpět do Shadoku", "Tato stránka předává přihlášení aplikaci Shadoku pro Android. Otevřete ji v telefonu, kde jste přihlašování začali."],
    ro: ["Te-ai autentificat", "Atinge butonul ca să revii în aplicație.", "Autentificarea nu s-a încheiat", "Revino în aplicație și încearcă din nou.", "Înapoi la Shadoku", "Această pagină transmite o autentificare aplicației Shadoku pentru Android. Deschide-o pe telefonul pe care ai început."],
    hu: ["Bejelentkeztél", "Koppints a gombra, hogy visszatérj az alkalmazásba.", "A bejelentkezés nem fejeződött be", "Térj vissza az alkalmazásba, és próbáld újra.", "Vissza a Shadokuba", "Ez az oldal átadja a bejelentkezést az androidos Shadoku alkalmazásnak. Nyisd meg azon a telefonon, amelyen elkezdted."],
    tr: ["Giriş yaptınız", "Uygulamaya dönmek için düğmeye dokunun.", "Giriş tamamlanmadı", "Uygulamaya dönüp yeniden deneyin.", "Shadoku'ya dön", "Bu sayfa, girişi Android'deki Shadoku uygulamasına aktarır. Girişe başladığınız telefonda açın."],
    el: ["Συνδεθήκατε", "Πατήστε το κουμπί για να επιστρέψετε στην εφαρμογή.", "Η σύνδεση δεν ολοκληρώθηκε", "Επιστρέψτε στην εφαρμογή και δοκιμάστε ξανά.", "Επιστροφή στο Shadoku", "Αυτή η σελίδα μεταβιβάζει μια σύνδεση στην εφαρμογή Shadoku για Android. Ανοίξτε την στο τηλέφωνο όπου ξεκινήσατε."],
    fi: ["Olet kirjautunut sisään", "Palaa sovellukseen napauttamalla painiketta.", "Kirjautuminen ei päättynyt", "Palaa sovellukseen ja yritä uudelleen.", "Takaisin Shadokuun", "Tämä sivu välittää kirjautumisen Androidin Shadoku-sovellukselle. Avaa se puhelimessa, jolla aloitit."],
    vi: ["Bạn đã đăng nhập", "Chạm vào nút để quay lại ứng dụng.", "Đăng nhập chưa hoàn tất", "Hãy quay lại ứng dụng và thử lại.", "Quay lại Shadoku", "Trang này chuyển phiên đăng nhập cho ứng dụng Shadoku trên Android. Hãy mở trang trên điện thoại mà bạn đã bắt đầu."],
    ko: ["로그인되었습니다", "버튼을 눌러 앱으로 돌아가세요.", "로그인이 완료되지 않았습니다", "앱으로 돌아가 다시 시도하세요.", "Shadoku로 돌아가기", "이 페이지는 안드로이드용 Shadoku 앱에 로그인을 넘겨줍니다. 로그인을 시작한 휴대폰에서 여세요."],
    ja: ["サインインしました", "ボタンをタップしてアプリに戻ってください。", "サインインが完了しませんでした", "アプリに戻って、もう一度お試しください。", "Shadokuに戻る", "このページは、Android版Shadokuアプリにサインインを引き渡します。サインインを始めたスマートフォンで開いてください。"],
    "zh-CN": ["您已登录", "点按按钮返回应用。", "登录未完成", "请返回应用后重试。", "返回 Shadoku", "此页面会把登录交给安卓版 Shadoku 应用。请在您开始登录的手机上打开。"],
    "zh-TW": ["您已登入", "點按按鈕返回 App。", "登入未完成", "請返回 App 後再試一次。", "返回 Shadoku", "此頁面會將登入交給 Android 版 Shadoku App。請在您開始登入的手機上開啟。"],
    ar: ["تمّ تسجيل دخولك", "اضغط على الزر للعودة إلى التطبيق.", "لم يكتمل تسجيل الدخول", "عُد إلى التطبيق وحاول مرة أخرى.", "العودة إلى Shadoku", "تنقل هذه الصفحة تسجيل الدخول إلى تطبيق Shadoku على أندرويد. افتحها على الهاتف الذي بدأت منه."],
  };
  function pick() {
    var tries = [];
    try { tries.push(window.localStorage.getItem("shadoku-lang") || ""); } catch (e) { /* no storage */ }
    tries = tries.concat(navigator.languages || [navigator.language || ""]);
    for (var i = 0; i < tries.length; i++) {
      var l = String(tries[i] || "");
      if (W[l]) return l;
      var low = l.toLowerCase();
      if (/^zh-(tw|hk|mo|hant)/.test(low)) return "zh-TW";
      if (/^zh/.test(low)) return "zh-CN";
      if (/^pt/.test(low)) return "pt-PT";
      var base = low.split("-")[0];
      if (W[base]) return base;
    }
    return "en";
  }
  var lang = pick(), t = W[lang];
  var q = new URLSearchParams(window.location.search);
  var code = q.get("code") || "", error = q.get("error") || "";
  var ok = /^[A-Za-z0-9_-]{43}$/.test(code);
  if (!/^[a-z_]{1,32}$/.test(error)) error = ok ? "" : "request";
  document.documentElement.lang = lang;
  if (lang === "ar") document.documentElement.dir = "rtl";
  document.getElementById("title").textContent = ok ? t[0] : t[2];
  document.getElementById("lead").textContent = ok ? t[1] : t[3];
  document.title = t[4];
  // the same address, for the app's package: the App Link filter that missed the redirect catches the tap
  var back = document.getElementById("back");
  var qs = ok ? "code=" + code : "error=" + error;
  back.href = "intent://" + window.location.host + "/app/auth/return?" + qs + "#Intent;scheme=https;package=net.shadoku.app;end";
  back.textContent = t[4];
  back.hidden = false;
  if (!/Android/i.test(navigator.userAgent || "")) {
    var note = document.getElementById("note");
    note.textContent = t[5];
    note.hidden = false;
  }
})();
