import type { HelpTopic } from '../types.js';

/** Turkish help topics for the 7 tabs of a single database (/databases/:id?tab=…). */
export const DATABASE_TAB_TOPICS_TR: Record<string, HelpTopic> = {
  'database.overview': {
    title: 'Veritabanı · Genel bakış',
    summary:
      'Bir veritabanını açtığınızda gelen ilk sekme: ona nasıl bağlanacağınız, anlık CPU ve bellek kullanımı ve ona bağlı servisler.',
    sections: [
      {
        heading: 'Bu sekmede ne var?',
        bullets: [
          'Üst kısımda motor, sürüm ve durum, yanında da Şimdi yedekle düğmesi görünür. Yeniden başlatma, durdurma, kabuk ve istemci ••• düğmesinin altındadır; Klasik düzende bunlar ayrı düğmelerdir.',
          'Bağlanın başlığı altında adres, kullanıcı adı ve veritabanı adı yazar (Klasik düzende Bağlantı ayrıntıları). Parola gizlidir; veritabanının yöneticileri onu istedikleri zaman görebilir veya kopyalayabilir.',
          'Veritabanı çalışırken o anki CPU ve bellek kullanımı da görünür.',
          'Onu kullanan servisler başlığı, bağlantı dizesini ortam değişkeni olarak alan servisleri listeler (Klasik düzende Bağlı uygulamalar).',
        ],
      },
      {
        heading: 'Sık yapılan işlemler',
        bullets: [
          "Web Studio'yu başlat (operatörler), verilere göz atabileceğiniz bir web sayfası açar. PostgreSQL, MySQL, MariaDB ve Redis uyumlu motorlarda çalışır.",
          'Bir servis bağlamak için o servisin Ortam sekmesini açın.',
          'Anlık görüntüler, geri yükleme ve yedekleme zamanlaması için Yedekler sekmesine geçin.',
          'Operatörler için: kabuk, veritabanı konteynerinde bir terminaldir; istemci, destekleyen motorlarda motorun kendi istemcisini kayıtlı kimlik bilgileriyle açar.',
        ],
        tip: 'Bir veritabanını silmek, harici kopyalar dahil bütün yedeklerini de siler. Geriye yalnızca veri birimi kalır; bu yüzden önce bir yedek indirin.',
      },
    ],
    related: [
      { label: 'Veritabanı · Yedekler', helpId: 'database.backups' },
      { label: 'Yedek merkezi', helpId: 'backups' },
      { label: 'Veritabanı listesi', helpId: 'databases' },
      { label: 'Terminal oturumları', helpId: 'terminals' },
    ],
  },

  'database.topology': {
    title: 'Veritabanı · Topoloji',
    summary:
      'Veritabanının şeması: motor, veri birimi, yedekleri ve ona bağlı bütün servisler.',
    sections: [
      {
        heading: 'Şemayı okumak',
        bullets: [
          'Bağlı her servisten veritabanına bir çizgi gider; böylece durdurma veya geri yüklemeden hangi uygulamaların etkileneceğini görürsünüz. Bir servisi açmak için üzerine tıklayın.',
          'Depolama kutusunda verileri tutan Docker biriminin adı yazar; Yedekler kutusu kaç yedek olduğunu gösterir.',
        ],
      },
    ],
    related: [
      { label: 'Sunucu geneli topoloji', helpId: 'topology' },
      { label: 'Birimler', helpId: 'volumes' },
    ],
  },

  'database.manifest': {
    title: 'Veritabanı · Manifest ve inceleme',
    summary:
      'Veritabanı konteynerinin gerçekte neyle çalıştığı: imaj, ortam değişkenleri, birim bağlamaları, ağlar ve kaynak sınırları. Yalnızca görüntülenir ve operatörler içindir.',
    sections: [
      {
        heading: 'Ne zaman işe yarar?',
        bullets: [
          'Yükseltmeden sonra hangi imajın ve sürüm etiketinin çalıştığını doğrulamak için.',
          'Panelin konteynere verdiği ortam değişkenlerini, bağlamaları ve ağları görmek için.',
          'Hangi CPU ve bellek sınırlarının geçerli olduğunu kontrol etmek için.',
        ],
        tip: 'Ortam değişkenlerinde veritabanı parolası açık olarak yazar; bu sayfayı kopyalarken veya paylaşırken dikkat edin. Durdurulmuş bir veritabanının konteyneri olmadığından gösterilecek bir şey de olmaz.',
      },
    ],
    related: [
      { label: 'Veritabanı · Genel bakış', helpId: 'database.overview' },
      { label: 'Veritabanı · Yedekler', helpId: 'database.backups' },
    ],
  },

  'database.files': {
    title: 'Veritabanı · Dosyalar',
    summary:
      'Operatörler için, çalışan veritabanı konteynerinin içindeki dosyaları gösteren bir gezgin. Dosyaları değiştirip silebilir de; bu yüzden veri dizinine yalnızca bakın, dokunmayın.',
    sections: [
      {
        heading: 'Güvenli kullanım',
        bullets: [
          'Asıl kullanım amacı yapılandırma dosyalarını (my.cnf, postgresql.conf, mongod.conf, …) okumaktır.',
          'Motor çalışırken veri dizinindeki dosyaları değiştirmeyin ve silmeyin; büyük olasılıkla verileriniz bozulur.',
          'Veri biriminin dışında yaptığınız değişiklikler, konteyner yeniden oluşturulduğunda (örneğin veritabanını durdurduğunuzda veya kaynak sınırlarını değiştirdiğinizde) kaybolur.',
        ],
        tip: "Verilerin kendisine mi bakmak istiyorsunuz? Operatörler, motor destekliyorsa Genel bakış sekmesinden Web Studio'yu başlatabilir.",
      },
    ],
    related: [
      { label: 'Veritabanı · Genel bakış', helpId: 'database.overview' },
      { label: 'Birim dosya gezgini', helpId: 'volumes' },
    ],
  },

  'database.backups': {
    title: 'Veritabanı · Yedekler',
    summary:
      'Bu veritabanının yedekleriyle ilgili her şey: hemen yedek alın, zamanlamayı ayarlayın, geri yükleyin, kontrol edin, indirin veya bir dökümü içe aktarın. Çoğu işlem için veritabanında admin (yönetici) rolü gerekir.',
    sections: [
      {
        heading: 'Anlık görüntü almak',
        steps: [
          'Sayfanın üstündeki Şimdi yedekle düğmesine basın. Veritabanı çalışıyor olmalıdır.',
          'Yedek; durumu, boyutu ve oluşturulma zamanıyla Veritabanı anlık görüntüleri altında görünür.',
          'Etkin bir harici hedef varsa yedek oraya da kopyalanır. Hedefleri operatörler Yedekler sayfasından ekler.',
        ],
      },
      {
        heading: 'Geri yüklemek',
        steps: [
          'Veritabanı anlık görüntüleri altından bir yedek seçin.',
          'Geri yükle düğmesine basıp onaylayın. Mevcut verilerin yerine yedektekiler geçer; bağlı uygulamalarda kesinti olabilir.',
          'Kendinizde bir kopya bulundurmak isterseniz yedeğin menüsünden Döküm dosyasını indir seçeneğine (Klasik düzende indirme düğmesine) basın. İndirilen dosya şifreli değildir, güvenli bir yerde saklayın.',
        ],
      },
      {
        heading: 'Zamanlama ve saklama',
        bullets: [
          'Kendi zamanlamanızı kaydetmediyseniz veritabanı her gün yedeklenir ve en yeni 7 zamanlanmış döküm saklanır.',
          'Yedekleme zamanlaması bölümündeki Zamanlamayı değiştir ile bu veritabanına özel cron ayarını (günlük, 6 saatte bir, haftalık veya özel; sunucu saatine göre), yerelde ve harici hedefte kaç döküm saklanacağını ve harici kopyanın nereye gideceğini belirlersiniz. Zamanlanmış yedekleri de buradan kapatabilirsiniz.',
          'Yoğun kullanılan üretim veritabanlarını daha sık yedekleyin. Geç fark ettiğiniz bir sorunda, sorundan önceki bir yedeğe ulaşabilecek kadar döküm saklayın.',
          'En yeni sağlam yedek hiçbir zaman otomatik silinmez. Elle aldığınız anlık görüntülere de zamanlama dokunmaz.',
        ],
        tip: 'Bir dağıtımı geri almak kodunuzu eski haline getirir, verilerinizi değil. Verilerdeki bir hatayı düzeltmek için bir yedeği geri yükleyin.',
      },
      {
        heading: 'Ek koruma',
        bullets: [
          'İkisi de yedeğin menüsündedir (Klasik düzende düğmedir). Denetleme, dosyanın okunabildiğini sınar. Geri yüklemeyi doğrula ise yedeği ayrı ve yalıtılmış bir konteynere yükleyip seçtiğiniz sorguyu çalıştırır; canlı veritabanına dokunulmaz.',
          'Zamana göre kurtarma (PostgreSQL) her değişikliği saklar; böylece seçtiğiniz bir andaki verileri yeni bir veritabanına kurtarabilirsiniz.',
          'Yedek kopya (standby) (PostgreSQL, Redis, Valkey), gerektiğinde görevi devralabilecek ikinci bir kopya tutar.',
          'Açmadıklarınız Daha fazla koruma satırının altındadır; Klasik düzen bütün kartları gösterir.',
        ],
      },
    ],
    related: [
      { label: 'Döküm içe aktarma', helpId: 'database.import' },
      { label: 'Yedek merkezi (hedefler)', helpId: 'backups' },
      { label: 'Veritabanı · Genel bakış', helpId: 'database.overview' },
    ],
  },

  'database.logs': {
    title: 'Veritabanı · Loglar',
    summary:
      'Veritabanı konteynerinin son log satırları; birkaç saniyede bir yenilenir. Motor açılmadığında veya bağlantıları reddettiğinde işe yarar.',
    sections: [
      {
        heading: 'Motor loglarını okumak',
        bullets: [
          'Kaç satır görmek istediğinizi seçin (50 ile 500 arası). Logları kopyala düğmesi gördüklerinizi kopyalar. Durdurulmuş bir veritabanının logları görünmez.',
          '"Too many connections" hatası, uygulamaların motorun izin verdiğinden fazla bağlantı açtığı anlamına gelir. PostgreSQL kullanıyorsanız Ayarlar sekmesindeki PgBouncer yardımcı olabilir.',
          'Açılış satırları, motorun yeniden başlatma, yükseltme veya geri yükleme sonrasında sorunsuz açılıp açılmadığını gösterir.',
        ],
      },
    ],
    related: [
      { label: 'Veritabanı · Ayarlar', helpId: 'database.settings' },
      { label: 'Veritabanı · Genel bakış', helpId: 'database.overview' },
    ],
  },

  'database.settings': {
    title: 'Veritabanı · Ayarlar',
    summary:
      'Kaynak sınırları, panel dışından erişim, sürüm yükseltme ve silme. Kompakt düzen bunları, satırında ne ayarlı olduğu yazan kapalı gruplarda tutar.',
    sections: [
      {
        heading: 'Neleri değiştirebilirsiniz?',
        bullets: [
          'Kaynak tahsisleri: CPU ve bellek sınırları. Kaynak sınırlarını kaydet düğmesi bunları hemen uygular; çalışan veritabanı bu sırada kısa süreliğine yeniden başlar.',
          'Kendi makinenden tünel: veritabanını internete açmadan kendi bilgisayarınızda kullanmanızı sağlayan bir komut. Düğümlerdeki veritabanlarında görünmez.',
          'Genel erişim: veritabanını, izin verdiğiniz adresler için sunucunun bir portundan erişime açar.',
          'PgBouncer bağlantı havuzu (PostgreSQL): çok sayıda kısa bağlantı açan uygulamalara yardımcı olur.',
          'Ana sürüm yükseltmesi (PostgreSQL, MySQL, MariaDB, MongoDB): veriler yeni sürüme taşınırken veritabanı durur. Eski birim, siz yükseltmeyi tamamlayana kadar saklanır.',
        ],
      },
      {
        heading: 'Silmek',
        bullets: [
          'Tehlikeli bölge kartındaki Veritabanını sil düğmesi, veritabanını ve harici kopyalar dahil bütün yedeklerini kaldırır.',
          'Veri birimi saklanır. Bir operatör, yeni bir veritabanı oluştururken onu yeniden bağlayabilir.',
          'Bağlı servisler varken silme reddedilir; yine de silmek için Servisler bağlı olsa bile zorla sil kutusunu işaretleyin.',
        ],
        tip: 'Silmeden önce bir yedek indirin ve hangi servislerin bağlı olduğunu not edin: bağlantı değişkenlerini (örneğin DATABASE_URL) bir sonraki dağıtımda kaybederler.',
      },
    ],
    related: [
      { label: 'Genel erişim', helpId: 'database.public-access' },
      { label: 'Veritabanı · Yedekler', helpId: 'database.backups' },
      { label: 'Veritabanı · Genel bakış', helpId: 'database.overview' },
    ],
  },

  'database.public-access': {
    title: 'Veritabanı · Genel erişim',
    summary:
      'Veritabanını, panelin dışındaki istemciler için sunucunun bir portundan erişime açar. Bağlantılar küçük bir Traefik yan konteynerinden geçer ve yalnızca izin listesindeki adresler kabul edilir.',
    sections: [
      {
        heading: 'Açmak (operatörler)',
        steps: [
          'Ayarlar sekmesini açın ve Genel erişim anahtarını açın.',
          'Genel port alanına 1024 ile 65535 arasında boş bir port yazın; panelin veya bir servisin kullandığı bir port olmasın.',
          'İzin verilen kaynaklar altına bağlanabilecek istemci adreslerini veya CIDR aralıklarını yazın. En az bir tane gerekir; boş liste hiçbir zaman "herkes" anlamına gelmez ve /0 aralığı reddedilir.',
          'TLS seçeneğini belirleyin, ardından Etkinleştir düğmesine basın. Yan konteyner hemen başlar; durumunu ve varsa hatasını kartta görürsünüz.',
        ],
      },
      {
        heading: 'TLS',
        bullets: [
          'Yok (doğrudan geçiş) bağlantıyı olduğu gibi geçirir. Düğümlerdeki veritabanlarında ve TLS bağlantısını kendileri kuran MySQL ile MariaDB için tek seçenek budur.',
          "Yan konteynerde sonlandır seçeneğinde TLS'yi yan konteyner üstlenir. TLS ana makine adını kapsayan, yüklediğiniz bir sertifika ya da Traefik'in kendinden imzalı varsayılan sertifikası kullanılır (varsayılan sertifikayla sslmode=require çalışır, verify-full çalışmaz).",
        ],
      },
      {
        heading: 'Güvenlik',
        bullets: [
          'Bağlantı, veritabanının ROOT kimlik bilgilerini kullanır. Dışarıdan bağlanacak istemciler için yetkileri sınırlı bir kullanıcı oluşturun.',
          "İzin listesini dar tutun. Kart, çok geniş aralıklarda (IPv4 için /16'dan, IPv6 için /48'den kısa önekler) ve özel ağ aralıklarında sizi uyarır; çünkü Docker'ın kullanıcı alanı proxy'si istemci adresini köprü ağ geçidinin adresiyle değiştirebilir.",
          'Veritabanının yöneticileri bu ayarları görebilir; yalnızca sunucu operatörleri değiştirebilir.',
          'ClickHouse ve Meilisearch HTTP ile çalışır, onlara bir alan adı üzerinden erişilir. RabbitMQ henüz desteklenmiyor.',
        ],
        tip: 'Kapatmak için Genel erişim anahtarını kapatıp Genel erişimi devre dışı bırak düğmesine basın. Ayarlar saklanır, daha sonra yeniden açabilirsiniz.',
      },
    ],
    related: [
      { label: 'Veritabanı · Ayarlar', helpId: 'database.settings' },
      { label: 'Veritabanı · Genel bakış', helpId: 'database.overview' },
    ],
  },

  'database.import': {
    title: 'Veritabanı · Döküm içe aktarma',
    summary:
      'Elinizdeki bir dökümü bilgisayarınızdan veya (operatörseniz) bir yedek hedefinden bu veritabanına yükleyin. Yarıda kalan yükleme sürdürülebilir; işlemden önce bir güvenlik yedeği alınır.',
    sections: [
      {
        heading: 'Kabul edilen dosyalar',
        bullets: [
          "PostgreSQL: pg_dump özel biçim arşivi (-Fc) veya düz SQL; gzip'li olabilir. Tar ve dizin biçimleri kabul edilmez.",
          "MySQL / MariaDB: düz SQL dökümü; gzip'li olabilir.",
          "MongoDB: mongodump --archive dosyası; gzip'li olabilir.",
          'Redis / Valkey / KeyDB / Dragonfly: RDB anlık görüntüsü. Mevcut verilerin tamamının yerine geçer, bu yüzden önce onaylamanız istenir.',
          'ClickHouse, Meilisearch ve RabbitMQ için döküm içe aktarma yoktur.',
        ],
      },
      {
        heading: 'İçe aktarmak',
        steps: [
          'Yedekler sekmesini açın ve motorunuz için sunulan seçenekleri ayarlayın. Veritabanı çalışıyor olmalı ve sizde bu veritabanının admin (yönetici) rolü bulunmalıdır.',
          'Döküm dosyasını seçin ve Yükle ve içe aktar düğmesine basın. Yükleme sırasında ilerlemeyi görürsünüz.',
          'Yükleme yarıda kalırsa Son içe aktarmalar listesinde Devam et düğmesine basıp aynı dosyayı yeniden seçin; yalnızca eksik kalan kısım gönderilir.',
          'Operatörler dosya yüklemek yerine bir yedek hedefi seçip içindeki nesneleri listeleyebilir ve Nesneyi içe aktar düğmesine basabilir.',
        ],
      },
      {
        heading: 'Güvenlik ve sonuçlar',
        bullets: [
          'Önce bir güvenlik yedeği alınır ve anlık görüntüler arasında listelenir; içe aktarmayı geri almak için bu yedeği geri yükleyin. Bu adımı burada yalnızca operatörler atlayabilir.',
          '“Uyarılarla tamamlandı”, içe aktarmanın panelde kayıtlı kimlik bilgilerini değiştirdiği anlamına gelir. Uygulamalar artık bağlanamıyorsa güvenlik yedeğini geri yükleyin.',
          '24 saat boyunca ilerlemeyen yüklemelerin süresi dolar. İçe aktarmayı yükleme sürerken veya sırada beklerken iptal edebilirsiniz.',
        ],
      },
    ],
    related: [
      { label: 'Veritabanı · Yedekler', helpId: 'database.backups' },
      { label: 'Yedek merkezi (hedefler)', helpId: 'backups' },
    ],
  },
};
