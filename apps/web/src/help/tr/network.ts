import type { HelpTopic } from '../types.js';

export const NETWORK_TOPICS_TR: Record<string, HelpTopic> = {
  domains: {
    title: 'Alan adları',
    summary:
      'Bu panelin yönlendirdiği tüm alan adları: hangi servise gittikleri, HTTPS anahtarı, sertifikanın kalan günü ve durumu. Alan adlarını buradan ekleyebilir, düzenleyebilir ve kaldırabilirsiniz.',
    sections: [
      {
        heading: 'Bu sayfa ne işe yarar?',
        bullets: [
          'Bir alan adının hangi servise ait olduğunu, servisleri tek tek gezmeden bulursunuz.',
          'Sertifikanın kaç günü kaldığını ya da süresinin dolduğunu görürsünüz.',
          'Satırın menüsünden (Klasik düzende “Yönet” ile) DNS kontrolünü, yönlendirmeleri ve güvenlik kurallarını açarsınız. Aynı ayarlar servisin Alan adları sekmesinde de vardır.',
        ],
      },
      {
        heading: 'Alan adı nasıl eklenir?',
        steps: [
          '“Alan adı ekle” bölümünde servisi seçin ve alan adını yazın. Servisin Alan adları sekmesi de aynı işi yapar.',
          'DNS kaydını bu sunucuya yönlendirin. Ayarlar → Entegrasyonlar bölümünde açtıysanız Cloudflare kaydını panel sizin yerinize oluşturur.',
          "HTTPS açıksa ve Ayarlar → Güvenlik bölümünde bir Let's Encrypt e-postası varsa sertifika otomatik alınır.",
        ],
        tip: '“bekliyor”, panelin alan adının size ait olduğunun kanıtını beklediği ve onu henüz yönlendirmediği anlamına gelir. Gösterilen TXT kaydını ekleyin, sonra aynı yerdeki “Doğrula” düğmesine basın.',
      },
    ],
    related: [
      { label: 'Servis · Ağ ve alan adları', helpId: 'service.network' },
      { label: 'Traefik durumu', helpId: 'traefik' },
    ],
  },

  'domain-transfer': {
    title: 'Alan adı devrini kabul etme',
    summary:
      'Birisi size bir alan adı devrediyor. Bu alan adında hangi servisinizin yanıt vereceğini seçin ve devri kabul edin.',
    sections: [
      {
        heading: 'Kabul etmek için',
        steps: [
          'Alan adını ve kimin gönderdiğini kontrol edin.',
          'Servislerinizden birini seçin. O serviste admin (yönetici) olmanız gerekir.',
          '“Aktarımı kabul et” düğmesine basın. Alan adı hemen taşınır ve gönderenin servisi artık bu adreste yanıt vermez.',
          'Alan adında panel girişi ya da Compose rotası gerekiyorsa bunları yeniden ayarlayın; taşınma sırasında ikisi de silinir.',
        ],
      },
      {
        heading: 'İstemiyorsanız',
        body: [
          "Bir şey yapmanız gerekmez: bağlantı, sayfada yazan tarihte geçersiz olur ve alan adı olduğu yerde kalır. Devri siz iptal edemezsiniz; gönderen, alan adının bağlı olduğu servisin bir admin'i (yöneticisi) ya da bir operatör iptal edebilir.",
        ],
        tip: 'Devir tek bir e-posta adresine yapılır. O adrese ait hesapla giriş yapın.',
      },
    ],
    related: [
      { label: 'Alan adları', helpId: 'domains' },
      { label: 'Servis · Ağ ve alan adları', helpId: 'service.network' },
    ],
  },

  traefik: {
    title: 'Traefik',
    summary:
      "Traefik bu sunucunun ters proxy'sidir; buradan sunulan tüm alan adlarının trafiği ondan geçer. Bu sayfada sürümünü ve durumunu, sertifikalarını, yönlendiricilerini ve loglarını görürsünüz. Operatörler onu buradan güncelleyebilir ve yeniden başlatabilir.",
    sections: [
      {
        heading: 'Bu sayfaya ne zaman bakılır?',
        bullets: [
          'Bir alan adı 404 veriyorsa: “Yönlendiriciler” sekmesinde o alan adının bir yönlendiricisi olup olmadığına bakın.',
          'Sertifika sorunu varsa: “Sertifikalar” sekmesinde her alan adının sertifikasını kimin verdiği ve ne zaman biteceği yazar.',
          'Sayfa yeni bir Traefik sürümü olduğunu söylüyorsa: oradaki güncelleme düğmesine basın.',
        ],
      },
      {
        heading: "Traefik'i yeniden başlatma",
        body: [
          'Yeniden başlatma, tüm alan adlarının trafiğini birkaç saniye keser. Buna nadiren ihtiyaç duyarsınız: Traefik alan adı ve sertifika değişikliklerini çalışırken alır.',
        ],
        tip: 'Alan adları her servisin kendi sayfasından yönetilir ve rotaları onlardan üretilir; burada rota eklenmez. Kendi ek rotalarınızın yeri “Özel yapılandırma” sekmesidir.',
      },
    ],
    related: [
      { label: 'Alan adları', helpId: 'domains' },
      { label: 'Servis · Ağ ve alan adları', helpId: 'service.network' },
      { label: 'Tüneller (Cloudflare)', helpId: 'tunnels' },
      { label: 'Traefik · Özel yapılandırma', helpId: 'traefik.custom-config' },
      { label: 'Traefik · Yüklenen sertifikalar', helpId: 'traefik.certificates' },
      { label: 'Trafik analitiği', helpId: 'traffic-analytics' },
    ],
  },

  'traefik.custom-config': {
    title: 'Traefik · Özel yapılandırma',
    summary:
      'Kendi ek Traefik rotalarınız (yönlendiriciler, servisler, ara katmanlar, TLS seçenekleri). Üretilen rotaların yanında, custom.yml dosyasında durur; yeniden başlatma ve yükseltmelerden sonra da kalır. Yalnızca operatörler kullanabilir.',
    sections: [
      {
        heading: 'Uyulması gereken kurallar',
        bullets: [
          'En üst düzeyde yalnızca http (routers, middlewares, services, serversTransports), tcp (routers, services, middlewares) ve tls.options kullanılabilir.',
          'Tanımladığınız her ad custom- ya da custom_ ile başlar; böylece üretilen bir rotayla asla çakışmaz.',
          "HTTP yönlendiricileri web / websecure giriş noktalarını kullanır; TCP yönlendiricileri websecure'u belirtmek zorundadır. Öncelikler panelin kendi yönlendiricisinden düşük kalır.",
          "Kullanılabilecek tek sertifika çözümleyicisi letsencrypt'tir ve bir ACME e-postası gerektirir.",
          'Reddedilenler: udp, tls.certificates ve tls.stores (bunların yerine sertifika yükleyin), eklentiler, dosya yolları (certFile, keyFile, CA dosyaları), YAML takma adları ve birleştirme anahtarları.',
          "Düğümlerdeki proxy'ler özel yapılandırmayı almaz.",
        ],
      },
      {
        heading: 'Doğrulama, kaydetme ve geri dönme',
        steps: [
          '“Doğrula”, hiçbir şeyi değiştirmeden panelin kurallarını denetler.',
          "“Kaydet ve uygula”, kuralları yeniden denetler ve dosyayı geçici bir Traefik'te dener. Bu deneme başarısız olursa hiçbir şey uygulanmaz. Sonra dosyayı yazar ve çalışan proxy'yi izler.",
          'Çalışan Traefik dosyayı reddederse son sağlam sürüm geri yüklenir (ya da dosya kaldırılır); durum “rejected” (reddedildi) olur ve hata yazar.',
        ],
        tip: 'Panelin ürettiği bir ada (bir alan adı için oluşturduğu yönlendirici ya da servise) başvurabilirsiniz, ama uyarı alırsınız: o alan adı değişince ya da silinince bu ad da değişir ya da kaybolur.',
      },
    ],
    related: [
      { label: 'Traefik', helpId: 'traefik' },
      { label: 'Traefik · Yüklenen sertifikalar', helpId: 'traefik.certificates' },
    ],
  },

  'traefik.certificates': {
    title: 'Traefik · Yüklenen sertifikalar',
    summary:
      "Kendi yüklediğiniz TLS sertifikaları (satın alınmış bir joker sertifika, kurum içi bir CA). Yalnızca operatörler yükleyebilir. Yüklenen geçerli bir sertifika bir SSL alan adını tamamen kapsıyorsa, Let's Encrypt yerine o sertifika kullanılır.",
    sections: [
      {
        heading: 'Yükleme',
        bullets: [
          'PEM zincirini (önce alan adının kendi sertifikası) ve şifresiz özel anahtarı yapıştırın ya da dosya olarak seçin. RSA 2048 ve üstü, ECDSA P-256/P-384 ya da Ed25519 kabul edilir.',
          'Alan adları sertifikanın SAN listesinden okunur. Joker tek bir düzeyi kapsar: *.example.com, app.example.com için geçerlidir, a.b.example.com için değildir.',
          'Özel anahtar şifrelenerek saklanır; panel de API de onu bir daha göstermez.',
        ],
      },
      {
        heading: 'Kapsam ve bitiş tarihi',
        bullets: [
          "www'li ve www'siz ad birlikte kullanılıyorsa sertifika ikisini de kapsamalıdır; yoksa alan adı Let's Encrypt ile devam eder.",
          "Süresi dolan sertifika artık kullanılmaz ve alan adları Let's Encrypt'e döner. Yüklenen sertifikalar otomatik yenilenmez: süreleri dolmadan yenisiyle değiştirin.",
          "Bir sertifikayı silerseniz alan adları yeniden Let's Encrypt kullanır.",
        ],
        tip: "TLS'in proxy'de sonlandırıldığı genel veritabanı erişimi de, alan adını kapsayan yüklenmiş bir sertifikayı kullanır.",
      },
    ],
    related: [
      { label: 'Traefik', helpId: 'traefik' },
      { label: 'Alan adları', helpId: 'domains' },
    ],
  },

  networks: {
    title: 'Ağlar',
    summary:
      'Bu sunucudaki Docker ağları ve her birindeki konteynerler. Panelin servisler ve veritabanları için açtığı ağlar ayrı durur (Klasik düzende “yönetilen” yazar). Yalnızca operatörler görebilir. Kompakt düzende bu sayfayı Gelişmiş görünümde Topoloji → Docker ağları düğmesinden açarsınız.',
    sections: [
      {
        heading: 'Panel ağları nasıl kullanır?',
        bullets: [
          'Her Docker servisinin kendi ağı vardır; ona bağlı veritabanları da bu ağdadır. Traefik, ziyaretçileri ulaştırmak için bu ağa katılır.',
          'Bu yüzden iki servis varsayılan olarak birbirine bu yolla ulaşamaz. Ulaşmaları gerekiyorsa ikisini aynı projeye koyun, projeyi düzenleyin ve “Özel ağ” seçeneğini açın; her servis sonraki dağıtımında bu ağa katılır.',
          '“Yeni ağ” ve “Bağla”, panelin dışında kendi çalıştırdığınız konteynerler içindir.',
          'Panelin açtığı bir ağı silemez, panelin çalıştırdığı konteynerleri bağlayıp ayıramazsınız. Artık hiçbir şeyin kullanmadığı yönetilen bir ağı kaldırmayı Doktor önerir.',
        ],
        tip: 'Sunucuda olabildiğince az port açın: bir Docker ağının içindeki trafik port açmayı gerektirmez.',
      },
    ],
    related: [
      { label: 'Topoloji', helpId: 'topology' },
      { label: 'Docker sayfası', helpId: 'docker' },
    ],
  },

  tunnels: {
    title: 'Tüneller (Cloudflare)',
    summary:
      'Cloudflare Tunnel bağlayıcılarını (cloudflared) çalıştırın: servisleriniz, bu sunucuda gelen bağlantılar için hiç port açılmadan Cloudflare üzerinden internete açılır. NAT ya da sıkı bir güvenlik duvarı arkasında işe yarar.',
    sections: [
      {
        heading: 'Tünel kurma',
        steps: [
          "Cloudflare Zero Trust'ta bir cloudflared tüneli oluşturun ve bağlayıcı token'ını kopyalayın. Bu sayfadaki kılavuz her adımı gösterir.",
          "Burada “Yeni tünel” düğmesine basın, bir ad yazın, token'ı yapıştırın ve “Tüneli başlat” düğmesine basın.",
          "Cloudflare'de alan adınız için, kılavuzda gösterilen Traefik adresine giden bir Published application rotası ekleyin. Sonra aynı alan adını NineDeploy'daki servise de ekleyin.",
        ],
      },
      {
        heading: 'Bilmeniz gerekenler',
        bullets: [
          "Port yönlendirmeye gerek yoktur; bağlantı yalnızca içeriden dışarıya, Cloudflare'in uç sunucularına kurulur.",
          "Ziyaretçiler sertifikayı Cloudflare'den alır; bu yüzden NineDeploy'da o alan adının HTTPS'ini kapalı tutun.",
          "Buradan bir tüneli silmek yalnızca bu sunucudaki bağlayıcıyı kaldırır. Tünelin kendisini ve DNS kayıtlarını Cloudflare'de siz silin.",
        ],
        tip: 'Sayfa açılmıyorsa üç şeyi kontrol edin: tünel burada çalışıyor mu, Cloudflare onu Healthy gösteriyor mu ve alan adı iki tarafta da birebir aynı mı?',
      },
    ],
    related: [
      { label: 'Alan adları', helpId: 'domains' },
      { label: 'Traefik', helpId: 'traefik' },
    ],
  },

  topology: {
    title: 'Topoloji',
    summary:
      'Kurulumunuzun haritası: hangi adres hangi servise ulaşıyor, servisler hangi veritabanlarını kullanıyor.',
    sections: [
      {
        heading: 'Nasıl kullanılır?',
        bullets: [
          'Bir öğeye tıklayınca bağlı olduğu her şey parlar; ayrıntıları, birimleri ve ağları yanında açılır. Servislerin ve veritabanlarının kendi sayfasını açan bir düğmesi de vardır.',
          'Çizgiler neyin neye bağlı olduğunu gösterir; iki ucu da çalışan çizgide bir ışık ilerler. Servisi üstteki listeden de seçebilirsiniz.',
          "Telefonda ve tablette harita bir listedir. Klasik düzen Traefik'i, birimleri ve ağları seçebileceğiniz katmanlarda ayrı öğeler olarak çizer.",
          'Tek bir servisin ayrıntılı haritası, o servisin “Diğer” altındaki Mimari sekmesindedir.',
        ],
        tip: 'Bir veritabanını ya da birimi silmeden önce burada bulun: silerseniz ona bağlı servisler bozulur.',
      },
    ],
    related: [
      { label: 'Servis · Mimari', helpId: 'service.architecture' },
      { label: 'Ağlar', helpId: 'networks' },
    ],
  },
};
