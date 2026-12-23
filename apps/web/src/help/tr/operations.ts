import type { HelpTopic } from '../types.js';

/** 0.15 operations topics: terminals, traffic analytics and access grants. */
export const OPERATIONS_TOPICS_TR: Record<string, HelpTopic> = {
  terminals: {
    title: 'Terminal oturumları',
    summary:
      'Panelden açılan bütün kabuklar, açık olanlar da bitmiş olanlar da: kim açtı, nerede, ne zaman, ne kadar sürdü ve kaç bayt aktarıldı. Yazılanlar ve ekrana gelenler hiçbir zaman kaydedilmez. Yalnızca operatörler görür.',
    sections: [
      {
        heading: 'Kabuk nereden açılır?',
        bullets: [
          'Servis sayfası → Diğer → Terminal ve Exec: servisin konteynerinde gerçek bir terminal (TTY). Pencereyle birlikte yeniden boyutlanır.',
          'Veritabanı sayfası → Kabuk ya da İstemci (psql, mysql, redis-cli…). Kayıtlı kimlik bilgileri ortam değişkeniyle verilir, hiçbir zaman komut satırına yazılmaz.',
          'Sunucular sayfası → Panel sunucusu kabuğu ya da her düğüm için sunucu kabuğu. Yalnızca sunucu kabukları etkinken kullanılabilir.',
          'Düğümde kabuk açmak için düğüm ajanının v0.15.0 ya da daha yeni olması gerekir. Ajan eskiyse Sunucular sayfası bunu belirtir.',
        ],
      },
      {
        heading: 'Sınırlar ve oturumun bitmesi',
        bullets: [
          'Bir süre hiçbir şey yazılmazsa (boşta kalma zaman aşımı) ya da en uzun oturum süresi dolarsa oturum kapanır. İkisi de Ayarlar → Güvenlik → Terminaller bölümünde ayarlanır.',
          'Her kullanıcının aynı anda en fazla 3 açık terminali olabilir. Panelin tamamı için de ayrı bir üst sınır vardır.',
          'Sonlandır, açık bir oturumu hemen bitirir. Kullanıcı "An operator terminated this session" iletisini görür (oturumu bir operatör sonlandırdı).',
          'Her başlangıç ve bitiş Etkinlik sayfasındaki denetim kaydına yazılır. Sunucu kabukları ayrıca bir güvenlik bildirimi gönderir.',
        ],
      },
    ],
    related: [
      { label: 'Ayarlar · Güvenlik (Terminaller)', helpId: 'settings.security' },
      { label: 'Servis · Terminal ve Exec', helpId: 'service.terminal' },
      { label: 'Sunucular', helpId: 'servers' },
    ],
  },

  'traffic-analytics': {
    title: 'Trafik analitiği',
    summary:
      "Alan adı başına istek sayıları; siz açmadıkça çalışmaz. Traefik'in erişim logundan okunur ve durum sınıflarını, gecikme yüzdeliklerini ve gönderilen baytları gösterir. İstemci IP'si, yol, sorgu dizesi ya da başlık hiçbir zaman saklanmaz.",
    sections: [
      {
        heading: 'Açmak için',
        steps: [
          'Traefik → Trafik bölümünü açın (operatörler) ve analitiği açın.',
          'Traefik bir kez yeniden oluşturulur. Bu sırada bütün alan adlarında yaklaşık 1–2 saniye bağlantılar reddedilir; Traefik üzerinden açılıyorsa bu panel de buna dahildir.',
          'Sayılar bir dakika içinde gelmeye başlar. Sayfa, yeniden başlatma sırasında yanıtı alamadıysa ayarları yeniden okur.',
        ],
      },
      {
        heading: 'Sayıları okumak',
        bullets: [
          '1h ve 24h aralıkları dakikalık, 7d ve 30d aralıkları saatlik dilimlerle gösterilir. Dakikalık kayıtlar 48 saat, saatlik kayıtlar sizin belirlediğiniz süre kadar saklanır.',
          'Çubuklar her dilimi durum sınıflarına böler; çizgi ortalama gecikmedir. p50/p95/p99 değerleri bir gecikme histogramından tahmin edilir.',
          'Her servis kendi alan adlarını Genel bakış sekmesinde gösterir. Servisi açabilen herkes bunu görebilir.',
          'Düğümlerdeki proxy üzerinden geçen trafik henüz sayılmaz.',
        ],
      },
    ],
    related: [
      { label: 'Traefik', helpId: 'traefik' },
      { label: 'Servis · Genel bakış', helpId: 'service.overview' },
    ],
  },

  'access-grants': {
    title: 'Proje ve ortam erişimi',
    summary:
      'Yetki, bir kişinin rolünü bir projede, bir ortamda ya da bir projenin tek bir ortamdaki servislerinde yükseltir. Kişinin çalışma alanındaki koltuğu değişmez. Yetki hiçbir zaman rol düşürmez.',
    sections: [
      {
        heading: 'Erişim nasıl belirlenir?',
        bullets: [
          'Yetkiyi, çalışma alanının admin (yönetici) ya da owner (sahip) rolündeki kişileri verir: Çalışma alanları sayfası → Proje ve ortam erişimi. Aynı yerden askıya alabilir ya da iptal edebilirler.',
          'Geçerli rol, çalışma alanı koltuğu ile eşleşen bütün yetkilerin en yükseğidir. owner rolü yetki olarak verilemez; kimse kendi rolünden yükseğini veremez.',
          'Proje yetkisi projeyi, projenin veritabanlarını ve ona bağlı servisleri kapsar.',
          'Ortam yetkisi o ortamdaki servisleri kapsar (veritabanlarının ortamı yoktur).',
          'Proje + ortam yetkisi yalnızca projenin o ortamdaki servislerini kapsar.',
        ],
      },
      {
        heading: 'Misafirler',
        bullets: [
          'Yetkisi olan ama koltuğu olmayan kişi misafirdir. Yalnızca yetkilerinin kapsadığını görür.',
          'Misafirler servis ya da veritabanı oluşturamaz; üye listelerini, etiketleri ve çalışma alanı ayarlarını göremez.',
          'Bir üyeyi çıkarınca yetkileri de silinir. SCIM ile askıya alınan kişinin yetkileri, kimlik sağlayıcı onu yeniden etkinleştirene kadar askıda kalır.',
        ],
        tip: 'Birinin üretim ortamını yalnızca görmesini, diğer ortamlarda ise dağıtım yapabilmesini istiyorsanız ona viewer (izleyici) koltuğu, diğer ortamlar için de member (üye) yetkisi verin.',
      },
    ],
    related: [
      { label: 'Çalışma alanları', helpId: 'workspaces' },
      { label: 'Projeler', helpId: 'projects' },
    ],
  },
};
