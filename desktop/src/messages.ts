/** What the main process says to the user. English is the key, so a missing translation still reads. */

export type Language = 'en' | 'tr';

export const languageOf = (locale: string): Language => (locale.toLowerCase().startsWith('tr') ? 'tr' : 'en');

const TR: Record<string, string> = {
  'Enter the address of the panel.': 'Panelin adresini yazın.',
  'That is not a valid address.': 'Bu geçerli bir adres değil.',
  'Only http and https addresses can be opened.': 'Yalnızca http ve https adresleri açılabilir.',
  'Leave the user name and password out of the address.': 'Adrese kullanıcı adı ve parola yazmayın.',
  'Enter the panel address without a path, for example https://panel.example.com': 'Panel adresini yol olmadan yazın, örneğin https://panel.example.com',
  '{origin} is already in the list.': '{origin} zaten listede.',
  'That instance is no longer in the list.': 'Bu örnek artık listede değil.',
  'Could not reach {origin}: {why}': '{origin} adresine ulaşılamadı: {why}',
  '{origin} redirects to {location}. Add that address instead.': '{origin} sizi {location} adresine yönlendiriyor. Onun yerine o adresi ekleyin.',
  '{origin} answers with a redirect.': '{origin} bir yönlendirmeyle cevap veriyor.',
  '{origin} does not answer like a NineDeploy panel.': '{origin} bir NineDeploy paneli gibi cevap vermiyor.',
  '{origin} answers with error {status}. The panel behind it may not be running.': '{origin} {status} hatasıyla cevap veriyor. Arkasındaki panel çalışmıyor olabilir.',
  '{name} could not be opened': '{name} açılamadı',
  '{name} stopped working': '{name} çalışmayı durdurdu',
  'The page ended unexpectedly.': 'Sayfa beklenmedik biçimde kapandı.',
  'Try again': 'Yeniden dene',
  'Close window': 'Pencereyi kapat',
  'this computer has no internet connection.': 'bu bilgisayarın internet bağlantısı yok.',
  'the name was not found. Check the spelling and the DNS record.': 'bu ad bulunamadı. Yazımını ve DNS kaydını denetleyin.',
  'the server is there but nothing listens on this port. The panel may be off.': 'sunucu yerinde ama bu portta dinleyen yok. Panel kapalı olabilir.',
  'it did not answer in time. A firewall may block it, or the server is off.': 'zamanında cevap vermedi. Bir güvenlik duvarı engelliyor ya da sunucu kapalı olabilir.',
  'the connection was cut before an answer came.': 'cevap gelmeden bağlantı kesildi.',
  'its certificate is not trusted, has expired or belongs to another name.': 'sertifikası güvenilir değil, süresi dolmuş ya da başka bir ada ait.',
  'it does not speak https on this port. Try the address with http:// if that is intended.': 'bu portta https konuşmuyor. Bilerek öyleyse adresi http:// ile deneyin.',
  'there is no route to this address from here.': 'buradan bu adrese giden bir yol yok.',
};

export type Say = (text: string, vars?: Record<string, string>) => string;

export const say =
  (language: Language): Say =>
  (text, vars = {}) =>
    ((language === 'tr' && TR[text]) || text).replace(/\{(\w+)\}/g, (_m, key: string) => vars[key] ?? '');

const NET_ERRORS: Array<[RegExp, string]> = [
  [/ERR_INTERNET_DISCONNECTED/, 'this computer has no internet connection.'],
  [/ERR_NAME_NOT_RESOLVED|ERR_NAME_RESOLUTION_FAILED/, 'the name was not found. Check the spelling and the DNS record.'],
  [/ERR_CONNECTION_REFUSED/, 'the server is there but nothing listens on this port. The panel may be off.'],
  [/ERR_(CONNECTION_)?TIMED_OUT|aborted due to timeout/, 'it did not answer in time. A firewall may block it, or the server is off.'],
  [/ERR_CONNECTION_(RESET|CLOSED|ABORTED)|ERR_EMPTY_RESPONSE/, 'the connection was cut before an answer came.'],
  [/ERR_CERT_/, 'its certificate is not trusted, has expired or belongs to another name.'],
  [/ERR_SSL_/, 'it does not speak https on this port. Try the address with http:// if that is intended.'],
  [/ERR_ADDRESS_(UNREACHABLE|INVALID)/, 'there is no route to this address from here.'],
];

/** Chromium's `net::ERR_…` in words; an error that is not known here stays as it is. */
export function networkReason(error: string, tell: Say): string {
  const known = NET_ERRORS.find(([pattern]) => pattern.test(error));
  return known ? tell(known[1]) : error;
}
