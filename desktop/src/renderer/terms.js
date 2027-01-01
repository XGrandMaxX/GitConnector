'use strict';
const $ = id => document.getElementById(id);
const copy = {
  en: {
    title: 'License agreement',
    use: 'Free for personal and commercial use, including paid client work.',
    restrictions: 'You own your projects. Reselling GitConnector or using its code in another product requires written permission.',
    paid: 'Accepting these terms starts no subscription. Future paid features require separate consent.',
    full: 'Full agreement', statement: 'I have read and accept the GitConnector license agreement.',
    local: 'Your choice is saved only in this user profile.', decline: 'Exit', accept: 'Accept and continue',
    error: 'Could not save your acceptance. Check that this profile is writable and try again.'
  },
  ru: {
    title: 'Пользовательское соглашение',
    use: 'Бесплатно для личной и коммерческой работы, включая платные заказы.',
    restrictions: 'Права на ваши проекты остаются у вас. Для перепродажи GitConnector или использования его кода в другом продукте нужно письменное разрешение.',
    paid: 'Принятие условий не оформляет подписку. Будущие платные функции потребуют отдельного согласия.',
    full: 'Полный текст на английском', statement: 'Я прочитал и принимаю условия использования GitConnector.',
    local: 'Согласие хранится только в этом профиле на устройстве.', decline: 'Выйти', accept: 'Принять и продолжить',
    error: 'Не удалось сохранить согласие. Проверьте права записи в профиль и повторите попытку.'
  }
};

function setLanguage(lang) {
  document.documentElement.lang = lang;
  for (const [id, text] of Object.entries(copy[lang])) $(id).textContent = text;
  for (const key of Object.keys(copy)) $(key).setAttribute('aria-pressed', String(key === lang));
}
$('decline').onclick = () => window.close();
async function init() {
  const terms = await window.agreement.read();
  if (!terms || !terms.text || !terms.version) throw new Error('No agreement');
  document.documentElement.dataset.theme = terms.theme || 'dark';
  setLanguage(/^ru\b/i.test(terms.language) ? 'ru' : 'en');
  for (const lang of Object.keys(copy)) $(lang).onclick = () => setLanguage(lang);
  $('license').textContent = terms.text;
  $('version').textContent = terms.version;
  $('agree').disabled = false;
  $('agree').onchange = () => { $('accept').disabled = !$('agree').checked; };
  $('accept').onclick = async () => {
    if (!$('agree').checked || $('accept').disabled) return;
    $('agree').disabled = $('accept').disabled = true;
    $('error').hidden = true;
    try {
      if (await window.agreement.accept(terms.version)) return;
    } catch { /* Keep the agreement open on failure. */ }
    $('error').hidden = false;
    $('agree').disabled = false;
    $('accept').disabled = !$('agree').checked;
  };
}
init().catch(() => {
  $('error').hidden = false;
  $('error').textContent = 'Could not read the agreement. Не удалось открыть соглашение.';
});
