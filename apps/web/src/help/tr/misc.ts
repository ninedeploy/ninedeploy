import type { HelpTopic } from '../types.js';

export const MISC_TOPICS_TR: Record<string, HelpTopic> = {
  general: {
    title: 'NineDeploy Yardım',
    summary:
      "NineDeploy, kendi sunucunuzda çalışan bir dağıtım panelidir. Git depolarınızı derler ya da hazır konteyner imajlarını alır, Traefik'in arkasında kesintisiz (blue-green) Docker sürümleri olarak yayına verir; veritabanlarını, alan adlarını, yedekleri, cron işlerini ve ekip erişimini de yönetir. Bu yardım bölmesi, o anda bulunduğunuz sayfayı anlatır. Yeniden açmak için istediğiniz yerde ? tuşuna basın.",
    sections: [
      {
        heading: 'Temel kavramlar',
        bullets: [
          'Servis — dağıtılabilen tek bir uygulama. Türü docker (konteynerler), pm2 (doğrudan sunucuda çalışan Node süreçleri) ya da compose (docker compose yığınları) olur.',
          "Dağıtım — bir derleme ve ardından yayına alma. Geri alma, eski bir dağıtımı yeniden başlatır: kayıtlı imaj duruyorsa onu, durmuyorsa aynı commit'i ya da imajı kullanır.",
          'Blue-green sürüm — yeni konteyner eskisinin yanında açılır ve ancak sağlık kontrolünü geçince trafik alır; başarısız bir sürüm çalışan sürüme dokunmaz. PM2 süreçlerinde ve sunucuda port açan konteynerlerde ise önce eski sürüm durur.',
          'Çalışma alanı / Proje / Etiket — servisleri gruplamanın birbirinden bağımsız, isteğe bağlı üç yolu. Çalışma alanları ayrıca ekip üyelerini ve rollerini de tutar.',
          'Hub — yaygın açık kaynak uygulamaları tek tıkla kurduğunuz şablon galerisi.',
          "Traefik — web trafiğinin giriş noktası. Alan adları onun üzerinden yönlenir (her düğümde ayrı bir Traefik çalışır). Bir Let's Encrypt e-postası ayarlandıktan sonra TLS sertifikaları kendiliğinden alınır.",
        ],
      },
      {
        heading: 'Ne nerede?',
        bullets: [
          'Dağıt grubu: Yeni (bir şey başlatmanın bütün yolları; Hub da bunun içinde), Manifest Oluşturucu, Panel, Servisler, Kuyruk.',
          'Düzenle grubu: Çalışma alanları, Projeler, Etiketler.',
          'Veri grubu: Veritabanları, Yedekler ve operatörler için Birimler.',
          'Ağ grubu: Alan adları, Traefik, Tüneller, Topoloji. Docker ağları Topoloji sayfasından açılır.',
          'Sistem grubu: İzleme, Ayarlar, Hakkında (sunucu operatörleri için ayrıca Etkinlik, Doktor, Docker, Kaynaklar, Sunucular, Terminaller ve Kullanıcılar). Docker, Sunucular, Tüneller ve Docker ağları yalnızca Gelişmiş Görünümde çıkar.',
        ],
      },
      {
        heading: 'Başlarken',
        steps: [
          'Giriş yapın. Operatörler Panel sayfasında bir "Başlarken" kartı görür; oradaki adımları izleyin.',
          "Özel depolar için bir operatör Kaynaklar sayfasında Git kimlik bilgisi ekler (kişisel erişim token'ı ya da SSH dağıtım anahtarı). Şablon, herkese açık imaj ya da herkese açık depo için buna gerek yoktur.",
          'Üst çubukta Yeni düğmesine basın, ne çalıştırmak istediğinizi seçin ve dağıtımı başlatın.',
          'Gerekirse servisin Alan adları sekmesinden bir alan adı, Veritabanları sayfasından da yönetilen bir veritabanı bağlayın.',
        ],
      },
      {
        heading: 'Takıldığınızda',
        body: [
          'Ayrıntılı kılavuzlar NineDeploy kurulumunuzun docs/ klasöründedir: manifest başvurusu, özel depo anlatımı, Traefik ile dışarı açma, veritabanları ve yedekler, RBAC, güvenlik/SSO ve belirtiye göre düzenlenmiş bir sorun giderme kılavuzu.',
          'Hakkında sayfası sürümünüzü, daha yenisinin çıkıp çıkmadığını ve kılavuzlara giden bir bağlantıyı gösterir. Operatörler güncelleme kanalını Ayarlar → Sistem bölümünde seçer; onlara açık olan Etkinlik sayfası olan biten her şeyin denetim kaydıdır.',
        ],
        tip: 'Bu yardım bölmesini yeniden açmak için herhangi bir sayfada ? (ya da F1) tuşuna basın. Büyüteç (⌘K / Ctrl+K) sizi adını yazdığınız servise, veritabanına ya da çoğu sayfaya götürür.',
      },
    ],
    related: [
      { label: 'Panel', helpId: 'dashboard' },
      { label: 'İlk uygulamanızı dağıtmak (Servisler)', helpId: 'services' },
      { label: 'Tek tıkla şablonlar (Hub)', helpId: 'hub' },
      { label: "Git kaynakları ve webhook'lar", helpId: 'sources' },
    ],
  },
};
