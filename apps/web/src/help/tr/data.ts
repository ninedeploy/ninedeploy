import type { HelpTopic } from '../types.js';

export const DATA_TOPICS_TR: Record<string, HelpTopic> = {
  databases: {
    title: 'Veritabanları',
    summary:
      "NineDeploy'un sizin için kurup çalıştırdığı veritabanları: PostgreSQL (pgvector ile), MySQL/MariaDB, Redis/Valkey/KeyDB/Dragonfly, MongoDB, ClickHouse, Meilisearch ve RabbitMQ.",
    sections: [
      {
        heading: 'Veritabanı oluşturmak',
        steps: [
          'Yeni veritabanı düğmesine basıp bir motor seçin. Kompakt düzende Veritabanı oluştur, Klasik düzenin basit görünümünde Şimdi oluştur düğmesi onu hemen kurar.',
          'Bir ad ve isterseniz sürüm, CPU ve bellek sınırı ile proje belirleyin. Kompakt düzende ad dışındakiler Diğer ayarlar altındadır.',
          'Veritabanı oluştur düğmesine basın. NineDeploy kimlik bilgilerini üretir ve veriler için bir birim oluşturur; parolaya daha sonra veritabanının Genel bakış sekmesinden bakabilirsiniz.',
        ],
      },
      {
        heading: 'Veritabanını bir servise bağlamak',
        steps: [
          'Servisin Ortam sekmesini açın ve Bağlı veritabanları bölümünü bulun.',
          'Veritabanını seçin, değişkene bir ad verin (örneğin DATABASE_URL) ve Bağla düğmesine basın.',
          'Servis, bağlantı dizesini bir sonraki dağıtımda ortam değişkeni olarak alır; kimlik bilgilerini elle kopyalamanız gerekmez.',
        ],
      },
      {
        heading: 'Web Studio',
        body: [
          "Operatörler, bir istemci kurmadan verilere göz atmak için veritabanının Genel bakış sekmesinden Web Studio'yu açabilir. PostgreSQL, MySQL ve MariaDB için Adminer, Redis uyumlu motorlar için Redis Commander açılır.",
        ],
        tip: 'Bir veritabanının adına tıklayınca yedeklerini, loglarını, topolojisini ve ayarlarını bulacağınız kendi sayfası açılır. Kompakt düzende listedeki ••• düğmesi yedek alır, adresini kopyalar veya veritabanını siler.',
      },
    ],
    related: [
      { label: 'Veritabanı ayrıntı sayfası', helpId: 'database.overview' },
      { label: 'Yedekler', helpId: 'backups' },
      { label: 'Servis · Ortam', helpId: 'service.environment' },
      { label: 'Düğümlerdeki veritabanları', helpId: 'database.on-nodes' },
    ],
  },

  volumes: {
    title: 'Birimler',
    summary:
      "NineDeploy'un bir sunucuda yönettiği Docker birimleri: onları kimin kullandığını ve boyutlarını görür, içlerindeki verilere göz atar, yedekler ve geri yüklersiniz. Operatörler içindir.",
    sections: [
      {
        heading: 'Göz atmak ve bağlamak',
        bullets: [
          'Her satır bir birimi, boyutunu ve onu kullanan servisi veya veritabanını gösterir.',
          'Yerleşik dosya gezginiyle dosyaları açabilir, değiştirebilir, yükleyebilir ve silebilirsiniz. Birimleri bir servise, o servisin Birimler sekmesinden bağlarsınız.',
          '“Geride kalanlar” altındaki birimler (Klasik düzende “Saklanan”) silinmiş bir kaynaktan kalmıştır. Bir veritabanını sildiğinizde birimi burada durur; onu yalnızca verilere artık ihtiyacınız yoksa silin.',
        ],
      },
      {
        heading: 'Anlık görüntüler',
        steps: [
          'Birimin anlık görüntülerini açın ve Şimdi yedekle düğmesine basın; etiket isteğe bağlıdır. Anlık görüntü Yedekler sayfasında da listelenir.',
          'Birimi eski haline döndürmek için bir anlık görüntüde Geri yükle düğmesine basın (mevcut içeriğin üzerine yazılır).',
          'Başka bir yerde de kopya bulundurmak için anlık görüntüyü indirin. İndirilen dosya şifreli değildir.',
        ],
        tip: 'Geri yüklemeden önce birimi kullanan servisi veya veritabanını durdurun; biri çalışırken geri yükleme reddedilir.',
      },
    ],
    related: [
      { label: 'Servis · Birimler sekmesi', helpId: 'service.volumes' },
      { label: 'Yedekler', helpId: 'backups' },
      { label: 'Düğümlerdeki birimler', helpId: 'volumes.on-nodes' },
    ],
  },

  backups: {
    title: 'Yedekler',
    summary:
      'Bütün yedekler tek listede; ayrıca kopyalandıkları S3 uyumlu harici hedefler. Zamanlamasını değiştirmediğiniz her veritabanı günde bir kez yedeklenir.',
    sections: [
      {
        heading: 'Hedefler (operatörler)',
        steps: [
          'Depolama ekle (Klasik düzende Hedef ekle) düğmesine basın; S3 uyumlu bir depolamanın (Cloudflare R2, AWS S3, MinIO, Wasabi, …) uç noktasını, bucket adını ve anahtarlarını girin.',
          "Hedefi kaydet düğmesine basın. Hedef hemen etkin olur; bucket'ın ve anahtarların çalıştığını görmek için menüsünden bağlantıyı test edin (Klasik düzende yanındaki test et).",
          'Yeni veritabanı ve birim yedekleri artık kendiliğinden yüklenir. Bir hedefi yine menüsünden duraklatırsınız (Klasik düzende etkin yazısına tıklayarak).',
        ],
      },
      {
        heading: 'Geri yüklemek',
        steps: [
          'Yedeği bu listede veya veritabanının kendi Yedekler sekmesinde bulun.',
          'Veritabanını o andaki haline döndürmek için Geri yükle düğmesine basın; mevcut verilerin üzerine yazılır. Birim anlık görüntüleri Birimler sayfasından geri yüklenir.',
          'İsterseniz dosyayı indirip başka bir yerde saklayın. İndirilen dosya şifreli değildir.',
        ],
      },
      {
        heading: 'Zamanlama ve saklama',
        bullets: [
          'Veritabanları varsayılan olarak her gün yedeklenir ve her birinin en yeni 7 zamanlanmış yedeği saklanır.',
          'Zamanlamayı ve kaç yedek saklanacağını her veritabanının kendi Yedekler sekmesinden değiştirirsiniz.',
        ],
        tip: "Yedekler sunucudan çıkmadan önce AES-256-GCM ile şifrelenir; bucket'ta yalnızca şifreli dosyalar durur.",
      },
    ],
    related: [
      { label: 'Veritabanı · Yedekler sekmesi', helpId: 'database.backups' },
      { label: 'Birimler', helpId: 'volumes' },
      { label: 'Veritabanları', helpId: 'databases' },
    ],
  },
};
