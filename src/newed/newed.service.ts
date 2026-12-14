import { Injectable, Logger, OnModuleInit, NotFoundException, UnauthorizedException, BadRequestException, ConflictException, ForbiddenException, ServiceUnavailableException, HttpException, HttpStatus } from '@nestjs/common';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Cron } from '@nestjs/schedule';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import * as RssParser from 'rss-parser';
import { PrismaService } from '../prisma/prisma.service';
import { UploadService } from '../common/upload/upload.service';

@Injectable()
export class NewEdService implements OnModuleInit {
  private readonly logger = new Logger(NewEdService.name);
  private readonly aiRateMap = new Map<number, number[]>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly uploadService: UploadService,
    private readonly jwtService: JwtService,
  ) { }

  async onModuleInit() {
    const [evCount, phCount, pulse] = await Promise.all([
      this.prisma.newEdLocalEvent.count({ where: { isAutoSynced: true } }),
      this.prisma.newEdDutyPharmacy.count({ where: { isAutoSynced: true } }),
      this.prisma.newEdCityPulse.findUnique({ where: { id: 'GLOBAL' } }),
    ]);
    if (evCount === 0 || phCount === 0) {
      this.syncExternalEdirneliData().catch((err) =>
        this.logger.warn(`Initial Edirneli sync failed: ${err?.message}`),
      );
    }
    if (!pulse?.weather || !pulse?.rates) {
      this.syncWeatherAndRates().catch((err) =>
        this.logger.warn(`Initial weather/rates sync failed: ${err?.message}`),
      );
    }
    this.syncEdirneNewsFromRss().catch((err) =>
      this.logger.warn(`Initial RSS news sync failed: ${err?.message}`),
    );
  }

  @Cron('*/15 * * * *')
  async handleScheduledWeatherAndRatesSync() {
    await this.syncWeatherAndRates();
  }

  async syncWeatherAndRates() {
    await this.ensureEdirneliDefaults();
    const [weather, rates] = await Promise.all([
      this.fetchEdirneWeatherFromApi(),
      this.fetchExchangeRatesFromApi(),
    ]);
    const updateData: any = {};
    if (weather) updateData.weather = weather;
    if (rates) updateData.rates = rates;
    if (Object.keys(updateData).length > 0) {
      await this.prisma.newEdCityPulse.update({
        where: { id: 'GLOBAL' },
        data: updateData,
      });
    }
  }

  @Cron('0 8,15,21 * * *')
  async handleScheduledEdirneliSync() {
    this.logger.log('Running scheduled 3x/day Edirneli events & pharmacies sync...');
    await this.syncExternalEdirneliData();
  }

  @Cron('0 */2 * * *')
  async syncEdirneNewsFromRss() {
    try {
      const ParserCtor: any = (RssParser as any).default || RssParser;
      const parser = new ParserCtor();
      const url = 'https://news.google.com/rss/search?q=Edirne&hl=tr&gl=TR&ceid=TR:tr';
      const feed = await parser.parseURL(url);
      let created = 0;
      if (feed?.items) {
        for (const item of feed.items.slice(0, 20)) {
          if (!item.link) continue;
          const existing = await this.prisma.webNewsItem.findUnique({ where: { link: item.link } });
          if (!existing) {
            await this.prisma.webNewsItem
              .create({
                data: {
                  title: item.title || '',
                  link: item.link,
                  pubDate: item.pubDate ? new Date(item.pubDate) : new Date(),
                  source: item.source || item.creator || 'Google Haberler',
                  contentSnippet: (item.content || item.contentSnippet || '').substring(0, 1000),
                  isActive: true,
                  isManual: false,
                },
              })
              .catch(() => {});
            created++;
          }
        }
      }
      this.logger.log(`RSS news sync complete: ${created} new items added`);
      return { created };
    } catch (err: any) {
      this.logger.warn(`RSS news sync failed: ${err?.message}`);
      return { created: 0 };
    }
  }

  async syncExternalEdirneliData() {
    const [liveEvents, livePharmacies, belData, valilikAnnouncements, duyuruNetItems] = await Promise.all([
      this.fetchLiveLocalEvents(),
      this.fetchLiveDutyPharmacies(),
      this.fetchEdirneBelediyesiGundem(),
      this.fetchEdirneValilikDuyurular(),
      this.fetchDuyuruNetEdirne(),
    ]);

    const allEvents = [...liveEvents, ...belData.events];
    const seenAnn = new Set<string>();
    const allAnnouncements: any[] = [];
    for (const item of [...valilikAnnouncements, ...belData.announcements, ...duyuruNetItems]) {
      const key = (item.title || '').toLowerCase().trim();
      if (!key || seenAnn.has(key)) continue;
      seenAnn.add(key);
      allAnnouncements.push(item);
    }

    if (allEvents.length > 0) {
      await this.prisma.$transaction([
        this.prisma.newEdLocalEvent.deleteMany({ where: { isAutoSynced: true } }),
        this.prisma.newEdLocalEvent.createMany({
          data: allEvents.map((ev) => ({
            title: ev.title,
            category: ev.category,
            eventDate: ev.eventDate,
            eventTime: ev.eventTime || null,
            venue: ev.venue,
            priceInfo: ev.priceInfo || null,
            ticketUrl: ev.ticketUrl || null,
            description: ev.description || null,
            isActive: true,
            isAutoSynced: true,
          })),
        }),
      ]);
    }

    if (livePharmacies.length > 0) {
      await this.prisma.$transaction([
        this.prisma.newEdDutyPharmacy.deleteMany({ where: { isAutoSynced: true } }),
        this.prisma.newEdDutyPharmacy.createMany({
          data: livePharmacies.map((ph) => ({
            name: ph.name,
            district: ph.district,
            address: ph.address,
            phone: ph.phone,
            mapUrl: ph.mapUrl || null,
            dutyDate: ph.dutyDate || null,
            isActive: true,
            isAutoSynced: true,
          })),
        }),
      ]);
    }

    if (allAnnouncements.length > 0) {
      await this.ensureEdirneliDefaults();
      const existingPulse = await this.prisma.newEdCityPulse.findUnique({ where: { id: 'GLOBAL' } });
      const prevAnnouncements = Array.isArray(existingPulse?.announcements)
        ? (existingPulse.announcements as any[])
        : [];
      const mergedMap = new Map<string, any>();
      for (const rawItem of [...allAnnouncements, ...prevAnnouncements]) {
        const key = (rawItem?.title || '').toLowerCase().trim();
        if (!key || mergedMap.has(key)) continue;
        const detailLow = (rawItem?.detail || '').toLocaleLowerCase('tr-TR');
        const linkLow = (rawItem?.link || '').toLowerCase();
        const normalizedTag =
          detailLow.includes('valili') || linkLow.includes('edirne.gov.tr')
            ? 'Valilik'
            : detailLow.includes('belediye') || linkLow.includes('edirne.bel.tr')
              ? 'Belediye'
              : rawItem?.tag || 'Kurum';
        mergedMap.set(key, { ...rawItem, tag: normalizedTag });
      }
      const parseAnnDate = (detail?: string): number => {
        if (!detail) return 0;
        const months: Record<string, number> = {
          oca: 0, ocak: 0,
          şub: 1, sub: 1, şubat: 1, subat: 1,
          mar: 2, mart: 2,
          nis: 3, nisan: 3,
          may: 4, mayıs: 4, mayis: 4,
          haz: 5, haziran: 5,
          tem: 6, temmuz: 6,
          ağu: 7, agu: 7, ağustos: 7, agustos: 7,
          eyl: 8, eylül: 8, eylul: 8,
          eki: 9, ekim: 9,
          kas: 10, kasım: 10, kasim: 10,
          ara: 11, aralık: 11, aralik: 11,
        };
        const m = detail.toLocaleLowerCase('tr-TR').match(/(\d{1,2})\s+([a-zçğıöşü]+)\s+(\d{4})/);
        if (m && months[m[2]] !== undefined) {
          return Date.UTC(Number(m[3]), months[m[2]], Number(m[1]));
        }
        return 0;
      };
      const mergedAnnouncements = Array.from(mergedMap.values())
        .sort((a, b) => parseAnnDate(b?.detail) - parseAnnDate(a?.detail))
        .slice(0, 40);
      await this.prisma.newEdCityPulse.update({
        where: { id: 'GLOBAL' },
        data: { announcements: mergedAnnouncements },
      });
    }

    this.logger.log(
      `Edirneli sync complete: ${allEvents.length} events, ${livePharmacies.length} pharmacies, ${allAnnouncements.length} announcements`,
    );
    return {
      syncedEvents: allEvents.length,
      syncedPharmacies: livePharmacies.length,
      syncedAnnouncements: allAnnouncements.length,
    };
  }

  // ==================== SITE SETTINGS ====================
  async getSiteSettings() {
    let settings = await this.prisma.newEdSiteSetting.findUnique({
      where: { id: 'GLOBAL' },
    });

    if (!settings) {
      settings = await this.prisma.newEdSiteSetting.create({
        data: {
          id: 'GLOBAL',
          siteName: 'Edirnego',
          tagline: 'Yeni Nesil Edirne Şehir Rehberi',
          description:
            'Tarihi yapılar, Mimar Sinan eserleri, meşhur tava ciğeri ve Edirne’ye dair güvenilir yerel rota rehberi.',
          contactEmail: 'info@edirnego.com',
          instagram: 'https://instagram.com/edirnego',
          facebook: 'https://facebook.com/edirnego',
          twitter: 'https://twitter.com/edirnego',
          heroBadge: 'EDİRNE ŞEHİR REHBERİ',
          heroTitle: "Edirne'yi Bir Edirneli Gibi Keşfedin",
          heroSubtitle:
            "Mimar Sinan'ın şaheserlerinden asırlık ciğercilere, tarihi köprülerden nehir kıyısı kahvelerine kadar doğrulanmış mekanlar ve yerel rehber rotaları.",
          popularTags: ['Selimiye Camii', 'Tava Ciğeri', 'Meriç Köprüsü', 'Badem Ezmesi', 'Edirne Peyniri'],
          stats: { totalPlaces: 50, curatedRoutes: 5, verifiedGuides: 100 },
          privacyPolicy:
            'Edirnego, kullanıcıların kişisel gizliliğine saygı duyar. Ziyaretçi deneyimini iyileştirmek için yalnızca anonim kullanım istatistikleri ve teknik çerezler toplanmaktadır. Kişisel verileriniz üçüncü şahıslarla paylaşılmaz.',
          termsOfService:
            'Edirnego üzerinde sunulan tüm gezi rehberleri, görseller ve içerikler bilgilendirme amaçlıdır. Ziyaret saatleri ve ücret bilgileri doğrulanmış olmakla birlikte resmi kurumların anlık değişikliklerinden doğabilecek durumlara karşı kontrol önerilir.',
          cookiePolicy:
            'Sitemizde yalnızca kullanıcı deneyimini optimize etmek, tema tercihlerini hatırlamak ve sayfa performansını ölçmek amacıyla standart çerezler kullanılmaktadır.',
        },
      });
    }

    return settings;
  }

  async updateSiteSettings(data: any) {
    await this.getSiteSettings();
    const { id, updatedAt, ...payload } = data;
    return this.prisma.newEdSiteSetting.update({
      where: { id: 'GLOBAL' },
      data: payload,
    });
  }

  // ==================== PLACE META ====================
  async getAllPlaceMetas() {
    return this.prisma.newEdPlaceMeta.findMany({
      orderBy: { placeId: 'asc' },
    });
  }

  async upsertPlaceMeta(placeId: number, data: any) {
    const { id, updatedAt, placeId: _ignored, ...payload } = data;
    return this.prisma.newEdPlaceMeta.upsert({
      where: { placeId },
      create: {
        placeId,
        ...payload,
      },
      update: payload,
    });
  }

  async bulkSeedPlaceMetas(items: Array<{ placeId: number;[key: string]: any }>) {
    let created = 0;
    for (const item of items) {
      const existing = await this.prisma.newEdPlaceMeta.findUnique({
        where: { placeId: item.placeId },
      });
      if (!existing) {
        await this.prisma.newEdPlaceMeta.create({ data: item });
        created++;
      }
    }
    return { created };
  }

  // ==================== PRATIK GUIDES ====================
  async getPratikGuides(onlyActive = true) {
    return this.prisma.newEdPratikGuide.findMany({
      where: onlyActive ? { isActive: true } : undefined,
      orderBy: [{ order: 'asc' }, { id: 'asc' }],
    });
  }

  async createPratikGuide(data: any) {
    const { id, createdAt, updatedAt, ...payload } = data;
    return this.prisma.newEdPratikGuide.create({ data: payload });
  }

  async updatePratikGuide(id: number, data: any) {
    const existing = await this.prisma.newEdPratikGuide.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`Pratik rehber #${id} bulunamadı.`);
    const { id: _id, createdAt, updatedAt, ...payload } = data;
    return this.prisma.newEdPratikGuide.update({
      where: { id },
      data: payload,
    });
  }

  async deletePratikGuide(id: number) {
    return this.prisma.newEdPratikGuide.delete({ where: { id } });
  }

  // ==================== LOCAL STORIES ====================
  async getLocalStories(onlyActive = true) {
    return this.prisma.newEdLocalStory.findMany({
      where: onlyActive ? { isActive: true } : undefined,
      orderBy: [{ order: 'asc' }, { id: 'asc' }],
    });
  }

  async createLocalStory(data: any) {
    const { id, createdAt, updatedAt, ...payload } = data;
    return this.prisma.newEdLocalStory.create({ data: payload });
  }

  async updateLocalStory(id: number, data: any) {
    const existing = await this.prisma.newEdLocalStory.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`Yerel hikaye #${id} bulunamadı.`);
    const { id: _id, createdAt, updatedAt, ...payload } = data;
    const updated = await this.prisma.newEdLocalStory.update({
      where: { id },
      data: payload,
    });
    if (
      existing.imageUrl &&
      payload.imageUrl !== undefined &&
      payload.imageUrl !== existing.imageUrl
    ) {
      await this.uploadService.deleteFile(existing.imageUrl).catch(() => {});
    }
    if (
      existing.authorAvatarUrl &&
      payload.authorAvatarUrl !== undefined &&
      payload.authorAvatarUrl !== existing.authorAvatarUrl
    ) {
      await this.uploadService.deleteFile(existing.authorAvatarUrl).catch(() => {});
    }
    return updated;
  }

  async deleteLocalStory(id: number) {
    const existing = await this.prisma.newEdLocalStory.findUnique({ where: { id } });
    const deleted = await this.prisma.newEdLocalStory.delete({ where: { id } });
    if (existing?.imageUrl) {
      await this.uploadService.deleteFile(existing.imageUrl).catch(() => {});
    }
    if (existing?.authorAvatarUrl) {
      await this.uploadService.deleteFile(existing.authorAvatarUrl).catch(() => {});
    }
    return deleted;
  }

  // ==================== SEED DEFAULTS ====================
  async seedDefaults(payload: {
    placeMetas?: any[];
    pratikGuides?: any[];
    localStories?: any[];
  }) {
    let metaCreated = 0;
    let pratikCreated = 0;
    let storiesCreated = 0;

    if (Array.isArray(payload.placeMetas)) {
      const res = await this.bulkSeedPlaceMetas(payload.placeMetas);
      metaCreated = res.created;
    }

    if (Array.isArray(payload.pratikGuides)) {
      for (const guide of payload.pratikGuides) {
        const exists = await this.prisma.newEdPratikGuide.findUnique({
          where: { slug: guide.slug },
        });
        if (!exists) {
          const { id, createdAt, updatedAt, ...data } = guide;
          await this.prisma.newEdPratikGuide.create({ data });
          pratikCreated++;
        }
      }
    }

    if (Array.isArray(payload.localStories)) {
      for (const story of payload.localStories) {
        const exists = await this.prisma.newEdLocalStory.findUnique({
          where: { slug: story.slug },
        });
        if (!exists) {
          const { id, createdAt, updatedAt, ...data } = story;
          await this.prisma.newEdLocalStory.create({ data });
          storiesCreated++;
        }
      }
    }

    await this.getSiteSettings();
    return { metaCreated, pratikCreated, storiesCreated };
  }

  // ==================== UPLOAD ====================
  async uploadFile(file: Express.Multer.File) {
    const url = await this.uploadService.handleFile(file, 'newed');
    return { url };
  }

  private toUsernameSlug(name: string): string {
    return (
      name
        .toLowerCase()
        .replace(/ğ/g, 'g')
        .replace(/ü/g, 'u')
        .replace(/ş/g, 's')
        .replace(/ı/g, 'i')
        .replace(/ö/g, 'o')
        .replace(/ç/g, 'c')
        .replace(/[^a-z0-9]+/g, '')
        .slice(0, 24) || 'isletme'
    );
  }

  // ==================== PLACE APPLICATIONS ====================
  async createApplication(
    data: {
      businessName: string;
      categoryName?: string;
      subCategoryId?: number;
      contactName: string;
      phone: string;
      email?: string;
      password?: string;
      address?: string;
      message?: string;
    },
    authHeader?: string,
  ) {
    const cleanBusinessName = data.businessName.trim();
    const derivedUsername = this.toUsernameSlug(cleanBusinessName);
    let cleanEmail = data.email?.trim().toLowerCase() || null;

    let loggedInUser: { id: number; email: string } | null = null;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      try {
        const decoded: any = this.jwtService.verify(authHeader.slice(7).trim());
        if (decoded?.sub) {
          const found = await this.prisma.user.findUnique({
            where: { id: Number(decoded.sub) },
            select: { id: true, email: true, isActive: true },
          });
          if (found && found.isActive !== false) {
            loggedInUser = { id: found.id, email: found.email };
            if (!cleanEmail) cleanEmail = found.email.toLowerCase();
          }
        }
      } catch {
        // Geçersiz/süresi dolmuş token varsa misafir gibi değerlendir
      }
    }

    const existingAppByName = await this.prisma.newEdPlaceApplication.findFirst({
      where: {
        businessName: { equals: cleanBusinessName, mode: 'insensitive' },
      },
    });
    if (existingAppByName) {
      throw new ConflictException('Bu işletme adı ile daha önce başvuru yapılmış. Lütfen farklı bir işletme adı girin.');
    }

    const existingPlace = await this.prisma.place.findFirst({
      where: {
        title: { equals: cleanBusinessName, mode: 'insensitive' },
      },
    });
    if (existingPlace) {
      throw new ConflictException('Bu işletme adı rehberde zaten kayıtlı. Lütfen farklı bir işletme adı girin.');
    }

    if (cleanEmail) {
      const existingAppByEmail = await this.prisma.newEdPlaceApplication.findFirst({
        where: {
          email: { equals: cleanEmail, mode: 'insensitive' },
        },
      });
      if (existingAppByEmail) {
        throw new ConflictException('Bu e-posta adresi ile daha önce işletme başvurusu yapılmış.');
      }
    }

    let createdUserId: number | null = loggedInUser ? loggedInUser.id : null;

    if (!loggedInUser) {
      if (!cleanEmail) {
        throw new BadRequestException('Oturum açmadan başvuru yaparken e-posta adresi zorunludur.');
      }
      const rawPassword = (data.password || '').trim();
      if (rawPassword.length < 6) {
        throw new BadRequestException('Oturum açmak için en az 6 karakterli bir şifre belirlemelisiniz.');
      }

      const existingEmailUser = await this.prisma.user.findFirst({
        where: { email: { equals: cleanEmail, mode: 'insensitive' } },
      });
      if (existingEmailUser) {
        throw new ConflictException('Bu e-posta adresi sistemde zaten kayıtlı. Lütfen giriş yaparak başvurun veya farklı bir e-posta adresi girin.');
      }

      const existingUsername = await this.prisma.user.findFirst({
        where: { username: derivedUsername },
      });
      if (existingUsername) {
        throw new ConflictException(
          `Bu işletme adından türetilen kullanıcı adı ("${derivedUsername}") zaten kullanılıyor. Lütfen farklı bir işletme adı seçin.`
        );
      }

      const hashedPassword = await bcrypt.hash(rawPassword, 10);
      const newUser = await this.prisma.user.create({
        data: {
          email: cleanEmail,
          username: derivedUsername,
          password: hashedPassword,
          name: data.contactName.trim(),
          phone: data.phone.trim(),
          roleId: 'USER',
          isActive: true,
        },
      });
      createdUserId = newUser.id;
    }

    return this.prisma.newEdPlaceApplication.create({
      data: {
        businessName: cleanBusinessName,
        categoryName: data.categoryName || null,
        subCategoryId: data.subCategoryId ? Number(data.subCategoryId) : null,
        contactName: data.contactName.trim(),
        phone: data.phone.trim(),
        email: cleanEmail,
        address: data.address || null,
        message: data.message || null,
        createdUserId,
        status: 'BEKLIYOR',
      },
    });
  }

  async getApplications() {
    const apps = await this.prisma.newEdPlaceApplication.findMany({
      orderBy: { createdAt: 'desc' },
    });
    const userIds = apps.map((a) => a.createdUserId).filter((id): id is number => Boolean(id));
    const placeIds = apps.map((a) => a.createdPlaceId).filter((id): id is number => Boolean(id));
    const [users, places, metas] = await Promise.all([
      userIds.length > 0
        ? this.prisma.user.findMany({
          where: { id: { in: userIds } },
          select: { id: true, username: true, email: true, name: true },
        })
        : Promise.resolve([]),
      placeIds.length > 0
        ? this.prisma.place.findMany({
          where: { id: { in: placeIds } },
          select: { id: true, title: true, isActive: true },
        })
        : Promise.resolve([]),
      placeIds.length > 0
        ? this.prisma.newEdPlaceMeta.findMany({
          where: { placeId: { in: placeIds } },
          select: { placeId: true, draftStatus: true, draftUpdatedAt: true, pendingDraft: true },
        })
        : Promise.resolve([]),
    ]);
    return apps.map((a) => {
      const place = a.createdPlaceId ? places.find((p) => p.id === a.createdPlaceId) : null;
      const meta = a.createdPlaceId ? metas.find((m) => m.placeId === a.createdPlaceId) : null;
      return {
        ...a,
        accountUser: a.createdUserId ? users.find((u) => u.id === a.createdUserId) || null : null,
        placeInfo: place
          ? {
            id: place.id,
            title: place.title,
            isActive: place.isActive,
            draftStatus: meta?.draftStatus || null,
            draftUpdatedAt: meta?.draftUpdatedAt || null,
            hasPendingDraft: Boolean(meta?.pendingDraft && meta?.draftStatus === 'BEKLIYOR'),
          }
          : null,
      };
    });
  }

  async updateApplication(id: number, data: any) {
    const existing = await this.prisma.newEdPlaceApplication.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`Başvuru #${id} bulunamadı.`);

    if (existing.createdUserId && (data.username !== undefined || data.accountEmail !== undefined || data.newPassword)) {
      const userUpdate: any = {};
      if (data.username !== undefined && String(data.username).trim()) {
        userUpdate.username = String(data.username).trim().toLowerCase();
      }
      if (data.accountEmail !== undefined && String(data.accountEmail).trim()) {
        userUpdate.email = String(data.accountEmail).trim().toLowerCase();
      }
      if (data.newPassword && String(data.newPassword).trim()) {
        userUpdate.password = await bcrypt.hash(String(data.newPassword).trim(), 10);
      }
      if (Object.keys(userUpdate).length > 0) {
        await this.prisma.user.update({
          where: { id: existing.createdUserId },
          data: userUpdate,
        });
      }
    }

    return this.prisma.newEdPlaceApplication.update({
      where: { id },
      data: {
        ...(data.businessName !== undefined ? { businessName: data.businessName } : {}),
        ...(data.categoryName !== undefined ? { categoryName: data.categoryName } : {}),
        ...(data.contactName !== undefined ? { contactName: data.contactName } : {}),
        ...(data.phone !== undefined ? { phone: data.phone } : {}),
        ...(data.email !== undefined ? { email: data.email } : {}),
        ...(data.address !== undefined ? { address: data.address } : {}),
        ...(data.message !== undefined ? { message: data.message } : {}),
        ...(data.status ? { status: data.status } : {}),
        ...(data.adminNote !== undefined ? { adminNote: data.adminNote } : {}),
      },
    });
  }

  async deleteApplication(id: number) {
    return this.prisma.newEdPlaceApplication.delete({ where: { id } });
  }

  // ==================== BUSINESS ACCOUNT & PORTAL ====================
  async createBusinessAccountFromApplication(
    appId: number,
    body: { username?: string; email?: string; password?: string },
  ) {
    const app = await this.prisma.newEdPlaceApplication.findUnique({ where: { id: appId } });
    if (!app) throw new NotFoundException(`Başvuru #${appId} bulunamadı.`);
    if (app.createdPlaceId && app.createdUserId) {
      throw new BadRequestException('Bu başvuru için zaten bir işletme hesabı oluşturulmuş.');
    }

    const baseSlug = this.toUsernameSlug(app.businessName);
    const username = (body.username || baseSlug).trim().toLowerCase();
    const email = (body.email || app.email || `${username}@edirnego.com`).trim().toLowerCase();
    const rawPassword = (body.password || '').trim();

    let user = app.createdUserId
      ? await this.prisma.user.findUnique({ where: { id: app.createdUserId } })
      : null;

    if (user) {
      if (rawPassword) {
        const hashedPassword = await bcrypt.hash(rawPassword, 10);
        user = await this.prisma.user.update({
          where: { id: user.id },
          data: { password: hashedPassword },
        });
      }
    } else {
      const effectivePassword = rawPassword || `Edn${Math.floor(100000 + Math.random() * 900000)}`;
      const hashedPassword = await bcrypt.hash(effectivePassword, 10);

      const existingUser = await this.prisma.user.findFirst({
        where: { OR: [{ email }, { username }] },
      });

      if (existingUser) {
        throw new ConflictException(
          existingUser.username === username
            ? `Kullanıcı adı "${username}" zaten kayıtlı. Lütfen farklı bir kullanıcı adı belirleyin.`
            : `E-posta "${email}" zaten kayıtlı. Lütfen farklı bir e-posta belirleyin.`
        );
      }

      user = await this.prisma.user.create({
        data: {
          email,
          username,
          password: hashedPassword,
          name: app.contactName,
          phone: app.phone,
          roleId: 'USER',
          isActive: true,
        },
      });
    }

    // Create empty, inactive Place
    const place = await this.prisma.place.create({
      data: {
        title: app.businessName,
        slug: 'foodplace.tsx',
        description: '',
        categoryId: 2,
        subCategoryId: app.subCategoryId || null,
        isActive: false,
        createdById: user.id,
        updatedById: user.id,
      },
    });

    // Create initial NewEdPlaceMeta
    await this.prisma.newEdPlaceMeta.upsert({
      where: { placeId: place.id },
      create: {
        placeId: place.id,
        address: app.address || '',
        phone: app.phone || '',
        placeType: 'YE_IC',
        dogrulamaKaynagi: 'İşletme Yetkilisi Beyanı',
        dogrulamaTarihi: 'Kasım 2026',
      },
      update: {},
    });

    // Grant PageAuthority
    await this.prisma.pageAuthority.upsert({
      where: {
        userId_sourceType_sourceId: {
          userId: user.id,
          sourceType: 'PLACE',
          sourceId: place.id,
        },
      },
      create: {
        userId: user.id,
        sourceType: 'PLACE',
        sourceId: place.id,
      },
      update: {},
    });

    // Update Application
    await this.prisma.newEdPlaceApplication.update({
      where: { id: appId },
      data: {
        status: 'ONAYLANDI',
        createdUserId: user.id,
        createdPlaceId: place.id,
      },
    });

    return {
      userId: user.id,
      username: user.username || username,
      email: user.email,
      password: rawPassword,
      placeId: place.id,
      placeTitle: place.title,
    };
  }

  async businessLogin(identifier: string, password: string) {
    const clean = identifier.trim().toLowerCase();
    const user = await this.prisma.user.findFirst({
      where: {
        OR: [{ email: clean }, { username: clean }],
      },
    });

    if (!user || !user.password) {
      throw new UnauthorizedException('Kullanıcı adı/e-posta veya şifre hatalı.');
    }

    const valid = await bcrypt.compare(password, user.password);
    if (!valid) {
      throw new UnauthorizedException('Kullanıcı adı/e-posta veya şifre hatalı.');
    }

    const payload = { sub: user.id, email: user.email, role: user.roleId };
    return {
      access_token: this.jwtService.sign(payload),
      user: {
        id: user.id,
        email: user.email,
        username: user.username,
        name: user.name,
        role: user.roleId,
      },
    };
  }

  async getMyBusinessPlaces(userId: number) {
    const [authorities, user] = await Promise.all([
      this.prisma.pageAuthority.findMany({
        where: { userId, sourceType: 'PLACE' },
      }),
      this.prisma.user.findUnique({ where: { id: userId }, select: { email: true } }),
    ]);
    const authPlaceIds = authorities.map((a) => a.sourceId);

    const emailApps = user?.email
      ? await this.prisma.newEdPlaceApplication.findMany({
        where: {
          email: { equals: user.email, mode: 'insensitive' },
          createdPlaceId: { not: null },
        },
        select: { createdPlaceId: true },
      })
      : [];
    const appPlaceIds = emailApps
      .map((a) => a.createdPlaceId)
      .filter((id): id is number => Boolean(id));

    const combinedIds = Array.from(new Set([...authPlaceIds, ...appPlaceIds]));

    const places = await this.prisma.place.findMany({
      where: {
        OR: [{ id: { in: combinedIds } }, { createdById: userId }],
      },
      include: { category: true, subCategory: true },
      orderBy: { id: 'desc' },
    });

    const placeIds = places.map((p) => p.id);
    const metas = await this.prisma.newEdPlaceMeta.findMany({
      where: { placeId: { in: placeIds } },
    });

    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    const sevenDaysAgo = new Date(today);
    sevenDaysAgo.setUTCDate(today.getUTCDate() - 6);

    const viewStats =
      placeIds.length > 0
        ? await this.prisma.newEdPlaceViewStat.findMany({
          where: {
            placeId: { in: placeIds },
            date: { gte: sevenDaysAgo },
          },
        })
        : [];

    const dayNames = ['Paz', 'Pzt', 'Sal', 'Çar', 'Per', 'Cum', 'Cmt'];

    return places.map((p) => {
      const meta = metas.find((m) => m.placeId === p.id) || null;
      const dailyViews: Array<{ date: string; label: string; count: number }> = [];
      for (let i = 0; i < 7; i++) {
        const d = new Date(sevenDaysAgo);
        d.setUTCDate(sevenDaysAgo.getUTCDate() + i);
        const iso = d.toISOString().slice(0, 10);
        const match = viewStats.find(
          (v) => v.placeId === p.id && v.date.toISOString().slice(0, 10) === iso,
        );
        dailyViews.push({
          date: iso,
          label: dayNames[d.getUTCDay()],
          count: match?.viewCount || 0,
        });
      }

      return {
        ...p,
        meta,
        totalViews: meta?.viewCount || 0,
        dailyViews,
      };
    });
  }

  async trackPlaceView(placeId: number) {
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);

    await this.prisma.newEdPlaceViewStat.upsert({
      where: { placeId_date: { placeId, date: today } },
      create: { placeId, date: today, viewCount: 1 },
      update: { viewCount: { increment: 1 } },
    });

    await this.prisma.newEdPlaceMeta.upsert({
      where: { placeId },
      create: { placeId, viewCount: 1 },
      update: { viewCount: { increment: 1 } },
    });

    return { ok: true };
  }

  // ==================== SITE ANALYTICS ====================
  async trackSitePageView(body: {
    sessionKey?: string;
    visitorKey?: string;
    path?: string;
    pageTitle?: string;
    referrer?: string;
    deviceType?: string;
  }) {
    const sessionKey = String(body?.sessionKey || '').trim().slice(0, 100);
    if (!sessionKey) return { ok: false };

    const rawPath = String(body?.path || '/').split('?')[0].trim() || '/';
    const path = rawPath.slice(0, 200);
    const pageTitle = body?.pageTitle ? String(body.pageTitle).trim().slice(0, 180) : undefined;
    const visitorKey = body?.visitorKey ? String(body.visitorKey).trim().slice(0, 100) : undefined;
    const referrer = body?.referrer ? String(body.referrer).trim().slice(0, 200) : undefined;
    const deviceType = body?.deviceType ? String(body.deviceType).trim().slice(0, 30) : undefined;

    const todayStr = new Date().toISOString().slice(0, 10);
    const today = new Date(todayStr + 'T00:00:00.000Z');

    await this.prisma.newEdDailyPageStat.upsert({
      where: { path_date: { path, date: today } },
      create: { path, pageTitle: pageTitle || null, date: today, viewCount: 1 },
      update: {
        viewCount: { increment: 1 },
        ...(pageTitle ? { pageTitle } : {}),
      },
    });

    await this.prisma.newEdSiteVisitSession.upsert({
      where: { sessionKey },
      create: {
        sessionKey,
        visitorKey: visitorKey || null,
        entryPath: path,
        lastPath: path,
        referrer: referrer || null,
        deviceType: deviceType || null,
        pageCount: 1,
      },
      update: {
        lastPath: path,
        pageCount: { increment: 1 },
        lastSeenAt: new Date(),
      },
    });

    return { ok: true };
  }

  async getSiteAnalyticsSummary(days = 30) {
    const safeDays = Math.min(Math.max(Number.isFinite(days) ? days : 30, 1), 90);
    const now = new Date();
    const todayStr = now.toISOString().slice(0, 10);
    const todayDate = new Date(todayStr + 'T00:00:00.000Z');

    const sinceDate = new Date(todayDate);
    sinceDate.setUTCDate(sinceDate.getUTCDate() - (safeDays - 1));

    const last7Date = new Date(todayDate);
    last7Date.setUTCDate(last7Date.getUTCDate() - 6);

    const [sessions, allTimeSessions, pageStats, topPlaceMetas] = await Promise.all([
      this.prisma.newEdSiteVisitSession.findMany({
        where: { startedAt: { gte: sinceDate } },
        orderBy: { startedAt: 'desc' },
        select: {
          sessionKey: true,
          visitorKey: true,
          entryPath: true,
          lastPath: true,
          referrer: true,
          deviceType: true,
          pageCount: true,
          startedAt: true,
          lastSeenAt: true,
        },
      }),
      this.prisma.newEdSiteVisitSession.count(),
      this.prisma.newEdDailyPageStat.findMany({
        where: { date: { gte: sinceDate } },
      }),
      this.prisma.newEdPlaceMeta.findMany({
        orderBy: { viewCount: 'desc' },
        take: 10,
        where: { viewCount: { gt: 0 } },
        select: { placeId: true, viewCount: true },
      }),
    ]);

    const placeIds = topPlaceMetas.map((m) => m.placeId);
    const placesMap = new Map<number, string>();
    if (placeIds.length > 0) {
      const places = await this.prisma.place.findMany({
        where: { id: { in: placeIds } },
        select: { id: true, title: true },
      });
      for (const p of places) placesMap.set(p.id, p.title);
    }

    const periodSessions = sessions.length;
    const uniqueVisitorsSet = new Set<string>();
    let periodPageviews = 0;
    let totalSessionPages = 0;
    let bounceCount = 0;
    let todaySessions = 0;
    let last7Sessions = 0;

    const depthBuckets = { one: 0, twoThree: 0, fourFive: 0, sixPlus: 0 };
    const deviceCounts = { mobile: 0, desktop: 0, tablet: 0 };
    const entryMap = new Map<string, number>();
    const referrerMap = new Map<string, number>();
    const dailySessionMap = new Map<string, number>();

    for (const s of sessions) {
      uniqueVisitorsSet.add(s.visitorKey || s.sessionKey);
      totalSessionPages += s.pageCount;
      if (s.pageCount <= 1) {
        bounceCount++;
        depthBuckets.one++;
      } else if (s.pageCount <= 3) {
        depthBuckets.twoThree++;
      } else if (s.pageCount <= 5) {
        depthBuckets.fourFive++;
      } else {
        depthBuckets.sixPlus++;
      }

      const dev = (s.deviceType || 'desktop').toLowerCase();
      if (dev === 'mobile') deviceCounts.mobile++;
      else if (dev === 'tablet') deviceCounts.tablet++;
      else deviceCounts.desktop++;

      const dayKey = s.startedAt.toISOString().slice(0, 10);
      dailySessionMap.set(dayKey, (dailySessionMap.get(dayKey) || 0) + 1);
      if (dayKey === todayStr) todaySessions++;
      if (s.startedAt >= last7Date) last7Sessions++;

      entryMap.set(s.entryPath, (entryMap.get(s.entryPath) || 0) + 1);
      const ref = s.referrer || 'Doğrudan / Direkt';
      referrerMap.set(ref, (referrerMap.get(ref) || 0) + 1);
    }

    let todayPageviews = 0;
    let last7Pageviews = 0;
    const dailyPageviewMap = new Map<string, number>();
    const pageAggMap = new Map<string, { path: string; pageTitle: string; views: number; todayViews: number }>();

    for (const ps of pageStats) {
      periodPageviews += ps.viewCount;
      const dayKey = ps.date.toISOString().slice(0, 10);
      dailyPageviewMap.set(dayKey, (dailyPageviewMap.get(dayKey) || 0) + ps.viewCount);
      if (dayKey === todayStr) todayPageviews += ps.viewCount;
      if (ps.date >= last7Date) last7Pageviews += ps.viewCount;

      const cur = pageAggMap.get(ps.path) || {
        path: ps.path,
        pageTitle: ps.pageTitle || ps.path,
        views: 0,
        todayViews: 0,
      };
      cur.views += ps.viewCount;
      if (ps.pageTitle) cur.pageTitle = ps.pageTitle;
      if (dayKey === todayStr) cur.todayViews += ps.viewCount;
      pageAggMap.set(ps.path, cur);
    }

    const dailySeries: Array<{ date: string; label: string; sessions: number; pageviews: number }> = [];
    for (let i = safeDays - 1; i >= 0; i--) {
      const d = new Date(todayDate);
      d.setUTCDate(d.getUTCDate() - i);
      const key = d.toISOString().slice(0, 10);
      dailySeries.push({
        date: key,
        label: d.toLocaleDateString('tr-TR', { day: '2-digit', month: 'short' }),
        sessions: dailySessionMap.get(key) || 0,
        pageviews: dailyPageviewMap.get(key) || 0,
      });
    }

    const topPages = Array.from(pageAggMap.values())
      .sort((a, b) => b.views - a.views)
      .slice(0, 50)
      .map((p) => ({
        ...p,
        sharePercent: periodPageviews > 0 ? Math.round((p.views / periodPageviews) * 1000) / 10 : 0,
      }));

    const topEntryPages = Array.from(entryMap.entries())
      .map(([path, count]) => ({ path, sessions: count }))
      .sort((a, b) => b.sessions - a.sessions)
      .slice(0, 10);

    const topReferrers = Array.from(referrerMap.entries())
      .map(([source, count]) => ({ source, sessions: count }))
      .sort((a, b) => b.sessions - a.sessions)
      .slice(0, 10);

    return {
      days: safeDays,
      overview: {
        todaySessions,
        todayPageviews,
        last7Sessions,
        last7Pageviews,
        periodSessions,
        periodPageviews,
        periodUniqueVisitors: uniqueVisitorsSet.size,
        allTimeSessions,
        avgPagesPerSession: periodSessions > 0 ? Math.round((totalSessionPages / periodSessions) * 10) / 10 : 0,
        bounceRate: periodSessions > 0 ? Math.round((bounceCount / periodSessions) * 1000) / 10 : 0,
      },
      dailySeries,
      depthDistribution: [
        { label: '1 Sayfa (Tek Sayfa)', count: depthBuckets.one },
        { label: '2 - 3 Sayfa', count: depthBuckets.twoThree },
        { label: '4 - 5 Sayfa', count: depthBuckets.fourFive },
        { label: '6+ Sayfa', count: depthBuckets.sixPlus },
      ],
      deviceBreakdown: deviceCounts,
      topPages,
      topEntryPages,
      topReferrers,
      topPlaces: topPlaceMetas.map((m) => ({
        placeId: m.placeId,
        title: placesMap.get(m.placeId) || `Mekan #${m.placeId}`,
        viewCount: m.viewCount,
      })),
      recentSessions: sessions.slice(0, 15),
    };
  }

  async updateMyBusinessPlace(
    userId: number,
    placeId: number,
    body: any,
    file?: Express.Multer.File,
    backFile?: Express.Multer.File,
    logoFile?: Express.Multer.File,
  ) {
    const [hasAuth, place, user] = await Promise.all([
      this.prisma.pageAuthority.findFirst({
        where: { userId, sourceType: 'PLACE', sourceId: placeId },
      }),
      this.prisma.place.findUnique({ where: { id: placeId } }),
      this.prisma.user.findUnique({ where: { id: userId }, select: { email: true } }),
    ]);
    const hasEmailApp =
      !hasAuth && place && place.createdById !== userId && user?.email
        ? await this.prisma.newEdPlaceApplication.findFirst({
          where: {
            createdPlaceId: placeId,
            email: { equals: user.email, mode: 'insensitive' },
          },
        })
        : null;
    if (!place || (!hasAuth && place.createdById !== userId && !hasEmailApp)) {
      throw new UnauthorizedException('Bu işletme sayfasını düzenleme yetkiniz yok.');
    }

    const existingMeta = await this.prisma.newEdPlaceMeta.findUnique({ where: { placeId } });
    const prevDraft = (existingMeta?.pendingDraft as Record<string, any>) || {};
    const prevDraftPic: string | null = prevDraft.pic_url !== undefined ? prevDraft.pic_url : place.pic_url;
    const prevDraftBackPic: string | null = prevDraft.back_pic_url !== undefined ? prevDraft.back_pic_url : place.back_pic_url;
    const prevDraftLogo: string | null = prevDraft.logoUrl !== undefined ? prevDraft.logoUrl : (existingMeta?.logoUrl || null);

    let pic_url = body.removePic === 'true' ? null : (body.pic_url !== undefined && body.pic_url !== '' ? body.pic_url : prevDraftPic);
    if (file) {
      pic_url = await this.uploadService.handleFile(file, 'places');
    }
    if ((file || body.removePic === 'true') && prevDraftPic && prevDraftPic !== pic_url && prevDraftPic !== place.pic_url) {
      await this.uploadService.deleteFile(prevDraftPic);
    }

    let back_pic_url =
      body.removeBackPic === 'true'
        ? null
        : body.back_pic_url !== undefined && body.back_pic_url !== ''
          ? body.back_pic_url
          : prevDraftBackPic;
    if (backFile) {
      back_pic_url = await this.uploadService.handleFile(backFile, 'places');
    }
    if ((backFile || body.removeBackPic === 'true') && prevDraftBackPic && prevDraftBackPic !== back_pic_url && prevDraftBackPic !== place.back_pic_url) {
      await this.uploadService.deleteFile(prevDraftBackPic);
    }

    let logoUrl =
      body.removeLogo === 'true'
        ? null
        : body.logoUrl !== undefined && body.logoUrl !== ''
          ? body.logoUrl
          : prevDraftLogo;
    if (logoFile) {
      logoUrl = await this.uploadService.handleFile(logoFile, 'places');
    }
    if ((logoFile || body.removeLogo === 'true') && prevDraftLogo && prevDraftLogo !== logoUrl && prevDraftLogo !== existingMeta?.logoUrl) {
      await this.uploadService.deleteFile(prevDraftLogo);
    }

    let oneCikanlar: string[] = [];
    if (body.oneCikanlar) {
      try {
        oneCikanlar = typeof body.oneCikanlar === 'string' ? JSON.parse(body.oneCikanlar) : body.oneCikanlar;
      } catch {
        oneCikanlar = [];
      }
    }

    const parseCoord = (v: any): number | null => {
      if (v === '' || v === null || v === undefined) return null;
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    };

    const draftPayload = {
      title: body.title !== undefined ? body.title : place.title,
      description: body.description !== undefined ? body.description : place.description,
      pic_url,
      back_pic_url,
      logoUrl,
      shortDescription: body.shortDescription !== undefined ? body.shortDescription : (existingMeta?.shortDescription || ''),
      address: body.address !== undefined ? body.address : (existingMeta?.address || ''),
      openingHours: body.openingHours !== undefined ? body.openingHours : (existingMeta?.openingHours || ''),
      entryFee: body.entryFee !== undefined ? body.entryFee : (existingMeta?.entryFee || ''),
      transportInfo: body.transportInfo !== undefined ? body.transportInfo : (existingMeta?.transportInfo || ''),
      phone: body.phone !== undefined ? body.phone : (existingMeta?.phone || ''),
      website: body.website !== undefined ? body.website : (existingMeta?.website || ''),
      enIyiZaman: body.enIyiZaman !== undefined ? body.enIyiZaman : (existingMeta?.enIyiZaman || ''),
      kimIcin: body.kimIcin !== undefined ? body.kimIcin : (existingMeta?.kimIcin || ''),
      latitude: body.latitude !== undefined ? parseCoord(body.latitude) : (existingMeta?.latitude ?? null),
      longitude: body.longitude !== undefined ? parseCoord(body.longitude) : (existingMeta?.longitude ?? null),
      showMap: body.showMap !== undefined ? (body.showMap === true || body.showMap === 'true') : (existingMeta?.showMap ?? true),
      campaignTitle: body.campaignTitle !== undefined ? body.campaignTitle : (existingMeta?.campaignTitle || ''),
      campaignDetail: body.campaignDetail !== undefined ? body.campaignDetail : (existingMeta?.campaignDetail || ''),
      campaignEndDate: body.campaignEndDate !== undefined ? body.campaignEndDate : (existingMeta?.campaignEndDate || ''),
      _ownerNote: body.ownerNote !== undefined ? String(body.ownerNote).trim() : (prevDraft._ownerNote || ''),
      oneCikanlar,
    };

    const updatedMeta = await this.prisma.newEdPlaceMeta.upsert({
      where: { placeId },
      create: {
        placeId,
        placeType: 'YE_IC',
        pendingDraft: draftPayload,
        draftStatus: 'BEKLIYOR',
        draftUpdatedAt: new Date(),
      },
      update: {
        pendingDraft: draftPayload,
        draftStatus: 'BEKLIYOR',
        draftUpdatedAt: new Date(),
      },
    });

    return { ...place, meta: updatedMeta, draftSaved: true };
  }

  // ==================== ADMIN: USERS & BUSINESS DRAFT REVIEW ====================
  async getAllUsers() {
    return this.prisma.user.findMany({
      select: {
        id: true,
        email: true,
        username: true,
        name: true,
        phone: true,
        roleId: true,
        isActive: true,
        isEdirnelim: true,
        loginCount: true,
        lastLoginAt: true,
        createdAt: true,
        updatedAt: true,
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async updateUserByAdmin(id: number, body: any) {
    const existing = await this.prisma.user.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`Kullanıcı #${id} bulunamadı.`);

    const data: any = {};
    if (body.name !== undefined) data.name = body.name;
    if (body.username !== undefined) {
      const normalizedUsername = body.username ? String(body.username).trim().toLowerCase() : null;
      if (normalizedUsername) {
        const dupUser = await this.prisma.user.findFirst({
          where: { username: normalizedUsername, id: { not: id } },
        });
        if (dupUser) {
          throw new ConflictException('Bu kullanıcı adı başka bir kullanıcı tarafından kullanılıyor.');
        }
      }
      data.username = normalizedUsername;
    }
    if (body.email !== undefined) {
      const normalizedEmail = String(body.email).trim().toLowerCase();
      if (!normalizedEmail) {
        throw new BadRequestException('E-posta adresi boş olamaz.');
      }
      const dupEmail = await this.prisma.user.findFirst({
        where: { email: normalizedEmail, id: { not: id } },
      });
      if (dupEmail) {
        throw new ConflictException('Bu e-posta adresi başka bir kullanıcı tarafından kullanılıyor.');
      }
      data.email = normalizedEmail;
    }
    if (body.phone !== undefined) data.phone = body.phone;
    if (body.roleId !== undefined) data.roleId = body.roleId;
    if (body.isActive !== undefined) data.isActive = Boolean(body.isActive);
    if (body.isEdirnelim !== undefined) data.isEdirnelim = Boolean(body.isEdirnelim);
    if (body.newPassword && String(body.newPassword).trim()) {
      data.password = await bcrypt.hash(String(body.newPassword).trim(), 10);
    }

    return this.prisma.user.update({
      where: { id },
      data,
      select: {
        id: true,
        email: true,
        username: true,
        name: true,
        phone: true,
        roleId: true,
        isActive: true,
        isEdirnelim: true,
        loginCount: true,
        lastLoginAt: true,
        createdAt: true,
        updatedAt: true,
      },
    });
  }

  async getAdminPlaceDetail(placeId: number) {
    const [place, meta] = await Promise.all([
      this.prisma.place.findUnique({
        where: { id: placeId },
        include: { category: true, subCategory: true },
      }),
      this.prisma.newEdPlaceMeta.findUnique({ where: { placeId } }),
    ]);
    if (!place) throw new NotFoundException(`Mekan #${placeId} bulunamadı.`);
    return { place, meta };
  }

  async adminSaveAndPublishPlace(placeId: number, body: any) {
    const existing = await this.prisma.place.findUnique({ where: { id: placeId } });
    if (!existing) throw new NotFoundException(`Mekan #${placeId} bulunamadı.`);

    const oneCikanlar: string[] = Array.isArray(body.oneCikanlar) ? body.oneCikanlar : [];
    const publishLive = body.isActive !== undefined ? Boolean(body.isActive) : true;

    const updatedPlace = await this.prisma.place.update({
      where: { id: placeId },
      data: {
        ...(body.title !== undefined ? { title: body.title } : {}),
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(body.pic_url !== undefined ? { pic_url: body.pic_url } : {}),
        ...(body.back_pic_url !== undefined ? { back_pic_url: body.back_pic_url } : {}),
        area1: oneCikanlar[0] ?? existing.area1,
        area2: oneCikanlar[1] ?? existing.area2,
        area3: oneCikanlar[2] ?? existing.area3,
        isActive: publishLive,
      },
    });

    if (body.pic_url !== undefined && existing.pic_url && existing.pic_url !== body.pic_url) {
      await this.uploadService.deleteFile(existing.pic_url);
    }
    if (body.back_pic_url !== undefined && existing.back_pic_url && existing.back_pic_url !== body.back_pic_url) {
      await this.uploadService.deleteFile(existing.back_pic_url);
    }

    const parseCoord = (v: any): number | null => {
      if (v === '' || v === null || v === undefined) return null;
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    };
    const lat = body.latitude !== undefined ? parseCoord(body.latitude) : undefined;
    const lng = body.longitude !== undefined ? parseCoord(body.longitude) : undefined;

    const updatedMeta = await this.prisma.newEdPlaceMeta.upsert({
      where: { placeId },
      create: {
        placeId,
        shortDescription: body.shortDescription || '',
        address: body.address || '',
        openingHours: body.openingHours || '',
        entryFee: body.entryFee || '',
        transportInfo: body.transportInfo || '',
        phone: body.phone || '',
        website: body.website || '',
        enIyiZaman: body.enIyiZaman || '',
        kimIcin: body.kimIcin || '',
        ...(lat !== undefined ? { latitude: lat } : {}),
        ...(lng !== undefined ? { longitude: lng } : {}),
        ...(body.showMap !== undefined ? { showMap: Boolean(body.showMap) } : {}),
        ...(body.campaignTitle !== undefined ? { campaignTitle: body.campaignTitle } : {}),
        ...(body.campaignDetail !== undefined ? { campaignDetail: body.campaignDetail } : {}),
        ...(body.campaignEndDate !== undefined ? { campaignEndDate: body.campaignEndDate } : {}),
        ...(body.logoUrl !== undefined ? { logoUrl: body.logoUrl } : {}),
        oneCikanlar,
        placeType: 'YE_IC',
        pendingDraft: null,
        draftStatus: null,
      },
      update: {
        ...(body.shortDescription !== undefined ? { shortDescription: body.shortDescription } : {}),
        ...(body.address !== undefined ? { address: body.address } : {}),
        ...(body.openingHours !== undefined ? { openingHours: body.openingHours } : {}),
        ...(body.entryFee !== undefined ? { entryFee: body.entryFee } : {}),
        ...(body.transportInfo !== undefined ? { transportInfo: body.transportInfo } : {}),
        ...(body.phone !== undefined ? { phone: body.phone } : {}),
        ...(body.website !== undefined ? { website: body.website } : {}),
        ...(body.enIyiZaman !== undefined ? { enIyiZaman: body.enIyiZaman } : {}),
        ...(body.kimIcin !== undefined ? { kimIcin: body.kimIcin } : {}),
        ...(lat !== undefined ? { latitude: lat } : {}),
        ...(lng !== undefined ? { longitude: lng } : {}),
        ...(body.showMap !== undefined ? { showMap: Boolean(body.showMap) } : {}),
        ...(body.campaignTitle !== undefined ? { campaignTitle: body.campaignTitle } : {}),
        ...(body.campaignDetail !== undefined ? { campaignDetail: body.campaignDetail } : {}),
        ...(body.campaignEndDate !== undefined ? { campaignEndDate: body.campaignEndDate } : {}),
        ...(body.logoUrl !== undefined ? { logoUrl: body.logoUrl } : {}),
        ...(body.oneCikanlar !== undefined ? { oneCikanlar } : {}),
        pendingDraft: null,
        draftStatus: null,
      },
    });

    return { place: updatedPlace, meta: updatedMeta };
  }

  async rejectPlaceDraft(placeId: number, note?: string) {
    const meta = await this.prisma.newEdPlaceMeta.findUnique({ where: { placeId } });
    const prevDraft = (meta?.pendingDraft as Record<string, any>) || {};
    return this.prisma.newEdPlaceMeta.update({
      where: { placeId },
      data: {
        draftStatus: 'REDDEDILDI',
        pendingDraft: {
          ...prevDraft,
          _adminNote: note?.trim() || 'Yönetici tarafından düzenleme istendi.',
        },
      },
    });
  }

  async getMyProfile(userId: number) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        username: true,
        name: true,
        phone: true,
        roleId: true,
        createdAt: true,
        updatedAt: true,
      },
    });
    if (!user) throw new NotFoundException('Kullanıcı bulunamadı.');
    return user;
  }

  async updateMyProfile(userId: number, data: { name?: string; phone?: string; newPassword?: string }) {
    const updateData: any = {};
    if (data.name !== undefined) updateData.name = data.name;
    if (data.phone !== undefined) updateData.phone = data.phone;
    if (data.newPassword && data.newPassword.trim()) {
      updateData.password = await bcrypt.hash(data.newPassword.trim(), 10);
    }
    const updated = await this.prisma.user.update({
      where: { id: userId },
      data: updateData,
      select: {
        id: true,
        email: true,
        username: true,
        name: true,
        phone: true,
        roleId: true,
        updatedAt: true,
      },
    });
    return updated;
  }

  // ==================== MEMBER AUTH (NEWEDWEB) ====================
  private async userHasBusiness(user: { id: number; email?: string | null; roleId?: string | null }) {
    if (user.roleId === 'ADMIN') return true;
    const [authCount, createdCount, appCount] = await Promise.all([
      this.prisma.pageAuthority.count({ where: { userId: user.id } }),
      this.prisma.place.count({ where: { createdById: user.id } }),
      user.email
        ? this.prisma.newEdPlaceApplication.count({
          where: {
            email: { equals: user.email, mode: 'insensitive' },
            createdPlaceId: { not: null },
          },
        })
        : Promise.resolve(0),
    ]);
    return authCount > 0 || createdCount > 0 || appCount > 0;
  }

  private async signMemberResponse(user: any) {
    const hasBusiness = await this.userHasBusiness(user);
    const payload = { sub: user.id, email: user.email, role: user.roleId || 'USER' };
    return {
      access_token: this.jwtService.sign(payload),
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.roleId || 'USER',
        isEdirnelim: Boolean(user.isEdirnelim),
        hasBusiness,
      },
    };
  }

  async memberRegister(data: { name: string; email: string; password: string; isEdirnelim?: boolean }) {
    const cleanEmail = data.email.trim().toLowerCase();
    const existing = await this.prisma.user.findUnique({ where: { email: cleanEmail } });
    if (existing) {
      throw new ConflictException('Bu e-posta adresi zaten kayıtlı.');
    }
    const hashedPassword = await bcrypt.hash(data.password, 10);
    const user = await this.prisma.user.create({
      data: {
        email: cleanEmail,
        name: data.name.trim(),
        password: hashedPassword,
        roleId: 'USER',
        isActive: true,
        isEdirnelim: Boolean(data.isEdirnelim),
      },
    });
    return this.signMemberResponse(user);
  }

  async memberLogin(email: string, password: string) {
    const cleanEmail = email.trim().toLowerCase();
    const user = await this.prisma.user.findUnique({ where: { email: cleanEmail } });
    if (!user || !user.password) {
      throw new UnauthorizedException('E-posta veya şifre hatalı.');
    }
    if (user.isActive === false) {
      throw new UnauthorizedException('Hesabınız pasif durumdadır.');
    }
    const valid = await bcrypt.compare(password, user.password);
    if (!valid) {
      throw new UnauthorizedException('E-posta veya şifre hatalı.');
    }
    const updatedUser = await this.prisma.user.update({
      where: { id: user.id },
      data: { loginCount: { increment: 1 }, lastLoginAt: new Date() },
    });
    return this.signMemberResponse(updatedUser);
  }

  async memberGoogleLogin(data: {
    credential?: string;
    email?: string;
    name?: string;
    googleId?: string;
    isEdirnelim?: boolean;
  }) {
    let email = data.email?.trim().toLowerCase();
    let name = data.name?.trim();
    let googleId = data.googleId;

    if (data.credential) {
      const parts = data.credential.split('.');
      if (parts.length !== 3) {
        throw new BadRequestException('Geçersiz Google kimlik bilgisi.');
      }
      const decoded = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
      email = decoded.email?.toLowerCase();
      name = decoded.name || name;
      googleId = decoded.sub || googleId;
    }

    if (!email) {
      throw new BadRequestException('Google hesabından e-posta alınamadı.');
    }

    let user = await this.prisma.user.findUnique({ where: { email } });
    if (user) {
      if (user.isActive === false) {
        throw new UnauthorizedException('Hesabınız pasif durumdadır.');
      }
      const updates: any = {
        loginCount: { increment: 1 },
        lastLoginAt: new Date(),
      };
      if (googleId && !user.googleId) updates.googleId = googleId;
      if (data.isEdirnelim !== undefined) updates.isEdirnelim = Boolean(data.isEdirnelim);
      user = await this.prisma.user.update({ where: { id: user.id }, data: updates });
    } else {
      user = await this.prisma.user.create({
        data: {
          email,
          name: name || email.split('@')[0],
          googleId: googleId || null,
          password: null,
          roleId: 'USER',
          isActive: true,
          isEdirnelim: Boolean(data.isEdirnelim),
          loginCount: 1,
          lastLoginAt: new Date(),
        },
      });
    }

    return this.signMemberResponse(user);
  }

  async getMemberMe(userId: number) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true, name: true, roleId: true, isEdirnelim: true },
    });
    if (!user) throw new NotFoundException('Kullanıcı bulunamadı.');
    const hasBusiness = await this.userHasBusiness(user);
    return {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.roleId,
      isEdirnelim: Boolean(user.isEdirnelim),
      hasBusiness,
    };
  }

  async updateMemberMe(userId: number, data: { name?: string; isEdirnelim?: boolean }) {
    const user = await this.prisma.user.update({
      where: { id: userId },
      data: {
        ...(data.name !== undefined ? { name: data.name.trim() } : {}),
        ...(data.isEdirnelim !== undefined ? { isEdirnelim: Boolean(data.isEdirnelim) } : {}),
      },
      select: { id: true, email: true, name: true, roleId: true, isEdirnelim: true },
    });
    const hasBusiness = await this.userHasBusiness(user);
    return {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.roleId,
      isEdirnelim: Boolean(user.isEdirnelim),
      hasBusiness,
    };
  }

  async createEdminSsoToken(userId: number) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true, name: true, roleId: true, isActive: true },
    });
    if (!user || user.isActive === false) {
      throw new UnauthorizedException('Oturum geçersiz.');
    }
    const hasBusiness = await this.userHasBusiness(user);
    if (!hasBusiness) {
      throw new ForbiddenException('İşletme yönetim paneli yetkiniz bulunmuyor.');
    }

    const ssoToken = this.jwtService.sign(
      { sub: user.id, email: user.email, role: user.roleId || 'USER', purpose: 'edmin-sso' },
      { expiresIn: '2m' },
    );

    return {
      sso_token: ssoToken,
      target_path: '/',
    };
  }

  async exchangeEdminSsoToken(ssoToken: string) {
    if (!ssoToken) {
      throw new BadRequestException('Geçiş kodu zorunludur.');
    }

    let decoded: any;
    try {
      decoded = this.jwtService.verify(ssoToken);
    } catch {
      throw new UnauthorizedException('Geçiş kodu geçersiz veya süresi dolmuş.');
    }

    if (decoded?.purpose !== 'edmin-sso' || !decoded?.sub) {
      throw new UnauthorizedException('Geçersiz geçiş kodu.');
    }

    const user = await this.prisma.user.findUnique({
      where: { id: Number(decoded.sub) },
      select: { id: true, email: true, name: true, roleId: true, isActive: true },
    });
    if (!user || user.isActive === false) {
      throw new UnauthorizedException('Kullanıcı hesabı aktif değil.');
    }

    const hasBusiness = await this.userHasBusiness(user);
    if (!hasBusiness) {
      throw new ForbiddenException('İşletme yönetim paneli yetkiniz bulunmuyor.');
    }

    const payload = { sub: user.id, email: user.email, role: user.roleId || 'USER' };
    return {
      access_token: this.jwtService.sign(payload),
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.roleId || 'USER',
        hasBusiness: true,
      },
    };
  }

  private loadBusinessAssistantRules(): string {
    const rulesDir = path.join(process.cwd(), 'prompts', 'business-assistant');
    if (!fs.existsSync(rulesDir)) return '';
    const files = fs
      .readdirSync(rulesDir)
      .filter((f) => f.toLowerCase().endsWith('.md'))
      .sort();
    return files
      .map((file) => fs.readFileSync(path.join(rulesDir, file), 'utf8').trim())
      .filter(Boolean)
      .join('\n\n---\n\n');
  }

  private getAiConfigPaths() {
    const dir = path.join(process.cwd(), 'prompts', 'business-assistant');
    return {
      dir,
      configPath: path.join(dir, 'config.json'),
      secretPath: path.join(dir, '.ai-secret.json'),
    };
  }

  private getAiAssistantConfigInternal() {
    const { configPath, secretPath } = this.getAiConfigPaths();
    let baseUrl = 'https://integrate.api.nvidia.com/v1';
    let model = process.env.NVIDIA_MODEL || 'meta/llama-3.3-70b-instruct';
    let apiKey = process.env.NVIDIA_API_KEY || '';

    if (fs.existsSync(configPath)) {
      try {
        const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        if (cfg?.baseUrl) baseUrl = String(cfg.baseUrl).trim().replace(/\/+$/, '');
        if (cfg?.model) model = String(cfg.model).trim();
      } catch {
        // ignore invalid config.json
      }
    }

    if (fs.existsSync(secretPath)) {
      try {
        const sec = JSON.parse(fs.readFileSync(secretPath, 'utf8'));
        if (sec?.apiKey) apiKey = String(sec.apiKey).trim();
      } catch {
        // ignore invalid secret file
      }
    }

    return { baseUrl, model, apiKey };
  }

  async getAiAssistantSettings() {
    const { baseUrl, model, apiKey } = this.getAiAssistantConfigInternal();
    const maskedKey = apiKey
      ? `${apiKey.slice(0, 6)}...${apiKey.slice(-4)}`
      : '';
    return {
      baseUrl,
      model,
      hasApiKey: Boolean(apiKey),
      maskedKey,
      presetModels: [
        'nvidia/nemotron-3-ultra-550b-a55b:free',
        'meta/llama-3.3-70b-instruct',
        'nvidia/llama-3.1-nemotron-70b-instruct',
        'qwen/qwen2.5-72b-instruct',
        'mistralai/mistral-large-2-instruct',
        'deepseek-ai/deepseek-r1',
        'meta/llama-3.1-8b-instruct',
      ],
    };
  }

  async updateAiAssistantSettings(data: { baseUrl?: string; model?: string; apiKey?: string }) {
    const { dir, configPath, secretPath } = this.getAiConfigPaths();
    fs.mkdirSync(dir, { recursive: true });

    const current = this.getAiAssistantConfigInternal();
    const nextBaseUrl = (data.baseUrl ?? current.baseUrl).trim().replace(/\/+$/, '') || 'https://integrate.api.nvidia.com/v1';
    const nextModel = (data.model ?? current.model).trim() || 'meta/llama-3.3-70b-instruct';

    fs.writeFileSync(
      configPath,
      JSON.stringify({ baseUrl: nextBaseUrl, model: nextModel }, null, 2),
      'utf8',
    );

    if (data.apiKey !== undefined && data.apiKey.trim()) {
      fs.writeFileSync(
        secretPath,
        JSON.stringify({ apiKey: data.apiKey.trim() }, null, 2),
        'utf8',
      );
    }

    return this.getAiAssistantSettings();
  }

  async fetchNvidiaModels() {
    const { baseUrl, apiKey } = this.getAiAssistantConfigInternal();
    const collected = new Set<string>();

    // 1. OpenRouter ücretsiz (:free) modellerini her zaman çek (herkese açık katalog)
    try {
      const orRes = await fetch('https://openrouter.ai/api/v1/models');
      if (orRes.ok) {
        const orJson: any = await orRes.json();
        if (Array.isArray(orJson?.data)) {
          for (const m of orJson.data) {
            const id = String(m?.id || '').trim();
            const isFree =
              id.endsWith(':free') ||
              (String(m?.pricing?.prompt) === '0' && String(m?.pricing?.completion) === '0');
            if (id && isFree) {
              collected.add(id);
            }
          }
        }
      }
    } catch {
      // OpenRouter erişilemezse devam et
    }

    // 2. NVIDIA NIM veya özel URL varsa ve API anahtarı tanımlıysa onun modellerini de ekle
    if (apiKey && !baseUrl.includes('openrouter.ai')) {
      try {
        const res = await fetch(`${baseUrl}/models`, {
          headers: { Authorization: `Bearer ${apiKey}` },
        });
        if (res.ok) {
          const json: any = await res.json();
          if (Array.isArray(json?.data)) {
            for (const m of json.data) {
              const id = String(m?.id || '').trim();
              if (id) collected.add(id);
            }
          }
        }
      } catch {
        // NVIDIA NIM erişilemezse OpenRouter listesiyle devam et
      }
    }

    return { models: Array.from(collected).sort() };
  }

  async chatWithBusinessAssistant(
    userId: number,
    rawMessage: string,
    history: Array<{ role: 'user' | 'assistant'; content: string }>,
  ) {
    const message = (rawMessage || '').trim();
    if (!message) {
      throw new BadRequestException('Mesaj boş olamaz.');
    }
    if (message.length > 2000) {
      throw new BadRequestException('Mesaj en fazla 2000 karakter olabilir.');
    }

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true, name: true, roleId: true, isActive: true },
    });
    if (!user || user.isActive === false) {
      throw new UnauthorizedException('Oturum geçersiz.');
    }
    const hasBusiness = await this.userHasBusiness(user);
    if (!hasBusiness) {
      throw new ForbiddenException('Bu asistan yalnızca işletme yetkisine sahip kullanıcılar içindir.');
    }

    const now = Date.now();
    const recent = (this.aiRateMap.get(userId) || []).filter((ts) => now - ts < 5 * 60 * 1000);
    if (recent.length >= 20) {
      throw new HttpException('Çok fazla istek gönderdiniz. Lütfen birkaç dakika sonra tekrar deneyin.', HttpStatus.TOO_MANY_REQUESTS);
    }
    recent.push(now);
    this.aiRateMap.set(userId, recent);

    const { baseUrl, model, apiKey } = this.getAiAssistantConfigInternal();
    if (!apiKey) {
      this.logger.warn('İşletme asistanı isteği geldi ancak NVIDIA API anahtarı yapılandırılmamış.');
      throw new ServiceUnavailableException('Şu an yapay zeka asistanımızda yoğunluk yaşanıyor, lütfen biraz sonra tekrar deneyin.');
    }

    const effectiveBaseUrl =
      apiKey.startsWith('sk-or-') && baseUrl.includes('integrate.api.nvidia.com')
        ? 'https://openrouter.ai/api/v1'
        : baseUrl;

    const rulesMarkdown = this.loadBusinessAssistantRules();
    const places = await this.getMyBusinessPlaces(userId);
    const placeSummary =
      places.length > 0
        ? places
            .slice(0, 5)
            .map((p: any) => {
              const meta = p.meta || {};
              return `- ${p.title} (Durum: ${p.isActive ? 'Yayında' : 'Taslak/Onay Bekliyor'}) | Kısa Açıklama: ${meta.shortDescription || 'Yok'} | Adres: ${meta.address || 'Yok'} | Saatler: ${meta.openingHours || 'Yok'}`;
            })
            .join('\n')
        : 'Henüz tanımlı bir işletme kaydı bulunamadı.';

    const systemPrompt = [
      rulesMarkdown || 'Sen EdirneGO İşletme Asistanısın. Sade ve nazik Türkçe yanıt ver.',
      '',
      '## Kullanıcının Mevcut İşletme Bağlamı',
      `İşletme Sahibi: ${user.name || user.email}`,
      placeSummary,
    ].join('\n');

    const sanitizedHistory = history
      .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
      .slice(-8)
      .map((m) => ({ role: m.role, content: m.content.slice(0, 1500) }));

    const res = await fetch(`${effectiveBaseUrl}/chat/completions`, {
      method: 'POST',
      signal: AbortSignal.timeout(55000),
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0.4,
        max_tokens: 700,
        messages: [
          { role: 'system', content: systemPrompt },
          ...sanitizedHistory,
          { role: 'user', content: message },
        ],
      }),
    });

    if (!res.ok) {
      const errBody = await res.text();
      this.logger.warn(`NVIDIA API hatası (${res.status}): ${errBody.slice(0, 300)}`);
      throw new ServiceUnavailableException('Yapay zeka servisinden şu an yanıt alınamıyor, lütfen tekrar deneyin.');
    }

    const json: any = await res.json();
    const reply = json?.choices?.[0]?.message?.content?.trim();
    if (!reply) {
      throw new ServiceUnavailableException('Yapay zeka servisinden boş yanıt döndü.');
    }

    return { reply, model };
  }

  // ==================== EDIRNELI HUB (NEWS, EVENTS, PHARMACIES, PULSE, WEATHER) ====================
  private async fetchExchangeRatesFromApi(): Promise<{ usd: number; eur: number } | null> {
    try {
      const [usdRes, eurRes] = await Promise.all([
        fetch('https://api.frankfurter.app/latest?from=USD&to=TRY'),
        fetch('https://api.frankfurter.app/latest?from=EUR&to=TRY'),
      ]);
      if (usdRes.ok && eurRes.ok) {
        const usdJson: any = await usdRes.json();
        const eurJson: any = await eurRes.json();
        const usd = Number(usdJson?.rates?.TRY);
        const eur = Number(eurJson?.rates?.TRY);
        if (usd > 0 && eur > 0) {
          return { usd: Number(usd.toFixed(2)), eur: Number(eur.toFixed(2)) };
        }
      }
    } catch {
      // ignore network error
    }
    return null;
  }

  private async fetchEdirneWeatherFromApi() {
    try {
      const res = await fetch(
        'https://api.open-meteo.com/v1/forecast?latitude=41.6771&longitude=26.5557&current=temperature_2m,relative_humidity_2m,weather_code,wind_speed_10m&daily=weather_code,temperature_2m_max,temperature_2m_min&forecast_days=5&timezone=Europe%2FIstanbul',
      );
      if (res.ok) {
        const json: any = await res.json();
        const times: string[] = json.daily?.time || [];
        const mins: number[] = json.daily?.temperature_2m_min || [];
        const maxs: number[] = json.daily?.temperature_2m_max || [];
        const codes: number[] = json.daily?.weather_code || [];
        const forecast = times.slice(0, 5).map((date, idx) => ({
          date,
          min: Math.round(mins[idx] ?? 8),
          max: Math.round(maxs[idx] ?? 17),
          code: codes[idx] ?? 0,
        }));
        return {
          temp: Math.round(json.current?.temperature_2m ?? 14),
          wind: Math.round(json.current?.wind_speed_10m ?? 12),
          humidity: Math.round(json.current?.relative_humidity_2m ?? 60),
          code: json.current?.weather_code ?? 0,
          min: forecast[0]?.min ?? 8,
          max: forecast[0]?.max ?? 17,
          forecast,
          updatedAt: new Date().toISOString(),
        };
      }
    } catch {
      // ignore network error
    }
    return null;
  }

  private decodeHtmlEntities(str: string): string {
    return str
      .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
      .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
      .replace(/&amp;/gi, '&')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;|&apos;/gi, "'")
      .replace(/&nbsp;/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  private async fetchEdirneBelediyesiGundem(): Promise<{ events: any[]; announcements: any[] }> {
    const TR_MONTH_NAMES = [
      'Ocak', 'Şubat', 'Mart', 'Nisan', 'Mayıs', 'Haziran',
      'Temmuz', 'Ağustos', 'Eylül', 'Ekim', 'Kasım', 'Aralık',
    ];
    const events: any[] = [];
    const announcements: any[] = [];
    const seen = new Set<string>();

    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0);
    const thirtyDaysAgo = new Date(startOfToday);
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

    try {
      const res = await fetch('https://www.edirne.bel.tr/gundem', {
        headers: { 'User-Agent': 'Mozilla/5.0' },
      });
      if (!res.ok) return { events, announcements };
      const html = await res.text();
      const blocks = html.split(/class="icerik-kutu"/i).slice(1);

      for (const block of blocks) {
        const hrefMatch = block.match(/href="(\/gundem\/haberdetay\?haberid=[^"]+)"/i);
        const titleMatch = block.match(/class="title"[^>]*>([\s\S]*?)<\/h4>/i);
        const dateMatch = block.match(/<small[^>]*>(\d{2})\.(\d{2})\.(\d{4})<\/small>/i);
        if (!titleMatch || !dateMatch) continue;

        const day = Number(dateMatch[1]);
        const month = Number(dateMatch[2]) - 1;
        const year = Number(dateMatch[3]);
        const itemDate = new Date(year, month, day, 12, 0, 0);
        if (itemDate < thirtyDaysAgo) continue;

        const title = this.decodeHtmlEntities(titleMatch[1].replace(/<[^>]*>/g, ''));
        if (!title || seen.has(title.toLowerCase())) continue;
        seen.add(title.toLowerCase());

        const formattedDate = `${day} ${TR_MONTH_NAMES[month] || ''} ${year}`.trim();
        const url = hrefMatch ? `https://www.edirne.bel.tr${hrefMatch[1]}` : 'https://www.edirne.bel.tr/gundem';
        const lower = title.toLocaleLowerCase('tr-TR');

        const isEvent =
          lower.includes('konser') ||
          lower.includes('senfoni') ||
          lower.includes('tiyatro') ||
          lower.includes('sergi') ||
          lower.includes('festival') ||
          lower.includes('kutlanacak') ||
          lower.includes('etkinlik') ||
          lower.includes('söyleşi') ||
          lower.includes('yarışma');

        if (isEvent) {
          if (itemDate < startOfToday) continue;
          let category = 'Etkinlik';
          if (lower.includes('konser') || lower.includes('senfoni')) category = 'Konser';
          else if (lower.includes('tiyatro')) category = 'Tiyatro';
          else if (lower.includes('sergi')) category = 'Sergi';
          else if (lower.includes('söyleşi')) category = 'Söyleşi';

          events.push({
            title,
            category,
            eventDate: formattedDate,
            eventTime: '',
            venue: 'Edirne Belediyesi',
            priceInfo: '',
            ticketUrl: url,
            description: '',
          });
        } else {
          announcements.push({
            title,
            detail: `${formattedDate} • Edirne Belediyesi`,
            tag: 'Belediye',
          });
        }
      }
    } catch {
      // ignore network error
    }

    return { events, announcements };
  }

  private async fetchEdirneValilikDuyurular(): Promise<any[]> {
    const MONTH_MAP: Record<string, number> = {
      oca: 0, ocak: 0,
      şub: 1, sub: 1, şubat: 1, subat: 1,
      mar: 2, mart: 2,
      nis: 3, nisan: 3,
      may: 4, mayıs: 4, mayis: 4,
      haz: 5, haziran: 5,
      tem: 6, temmuz: 6,
      ağu: 7, agu: 7, ağustos: 7, agustos: 7,
      eyl: 8, eylül: 8, eylul: 8,
      eki: 9, ekim: 9,
      kas: 10, kasım: 10, kasim: 10,
      ara: 11, aralık: 11, aralik: 11,
    };
    const TR_MONTH_NAMES = [
      'Ocak', 'Şubat', 'Mart', 'Nisan', 'Mayıs', 'Haziran',
      'Temmuz', 'Ağustos', 'Eylül', 'Ekim', 'Kasım', 'Aralık',
    ];
    const items: any[] = [];
    const seen = new Set<string>();
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0);
    const thirtyDaysAgo = new Date(startOfToday);
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

    try {
      const res = await fetch('https://www.edirne.gov.tr/duyurular', {
        headers: { 'User-Agent': 'Mozilla/5.0' },
      });
      if (!res.ok) return items;
      const html = await res.text();
      const blocks = html.split(/class="ministry-announcements"/i).slice(1);

      for (const block of blocks) {
        const dayMatch = block.match(/class="day"[^>]*>\s*(\d{1,2})\s*<\/div>/i);
        const monthMatch = block.match(/class="month"[^>]*>\s*([^\s<]+)\s+(\d{4})\s*<\/div>/i);
        const linkMatch = block.match(/class="announce-text"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
        if (!dayMatch || !monthMatch || !linkMatch) continue;

        const day = Number(dayMatch[1]);
        const monthKey = monthMatch[1].toLocaleLowerCase('tr-TR');
        const month = MONTH_MAP[monthKey];
        const year = Number(monthMatch[2]);
        if (month === undefined) continue;

        const itemDate = new Date(year, month, day, 12, 0, 0);
        if (itemDate < thirtyDaysAgo) continue;

        const title = this.decodeHtmlEntities(linkMatch[2].replace(/<[^>]*>/g, ''));
        if (!title || seen.has(title.toLowerCase())) continue;
        seen.add(title.toLowerCase());

        const rawHref = linkMatch[1].trim();
        const url = rawHref.startsWith('//') ? `https:${rawHref}` : rawHref.startsWith('/') ? `https://www.edirne.gov.tr${rawHref}` : rawHref;
        const formattedDate = `${day} ${TR_MONTH_NAMES[month]} ${year}`;

        items.push({
          title,
          detail: `${formattedDate} • Edirne Valiliği`,
          tag: 'Valilik',
          link: url,
        });
      }
    } catch {
      // ignore network error
    }

    return items;
  }

  private async fetchDuyuruNetEdirne(): Promise<any[]> {
    const MONTH_MAP: Record<string, number> = {
      oca: 0, ocak: 0, şub: 1, sub: 1, şubat: 1, subat: 1, mar: 2, mart: 2,
      nis: 3, nisan: 3, may: 4, mayıs: 4, mayis: 4, haz: 5, haziran: 5,
      tem: 6, temmuz: 6, ağu: 7, agu: 7, ağustos: 7, agustos: 7, eyl: 8, eylül: 8, eylul: 8,
      eki: 9, ekim: 9, kas: 10, kasım: 10, kasim: 10, ara: 11, aralık: 11, aralik: 11,
    };
    const items: any[] = [];
    const seen = new Set<string>();
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0);

    try {
      const res = await fetch('https://duyurunet.com/gundem/tr/tr/edirne', {
        headers: { 'User-Agent': 'Mozilla/5.0' },
      });
      if (!res.ok) return items;
      const rawHtml = await res.text();
      const html = rawHtml.replace(/\\\\"/g, "'").replace(/\\"/g, '"');
      const segments = html.split(/\/source\/WEB\/\d+"/i).slice(1);
      for (const seg of segments) {
        const srcMatch = seg.match(/"children":"([^"]+)"/i);
        const dateMatch = seg.match(/"children":"(\d{1,2})\s+([A-Za-zÇĞİÖŞÜçğıöşü]+)\s+(\d{4})(?:\s+\d{2}:\d{2})?"/i);
        const hrefMatch = seg.match(/"href":"(https:\/\/[^"]+)"/i);
        const titleMatch = seg.match(/line-clamp-2[\s\S]{0,350}?"children":"([^"]+)"/i);
        if (!dateMatch || !titleMatch) continue;

        const day = Number(dateMatch[1]);
        const month = MONTH_MAP[dateMatch[2].toLocaleLowerCase('tr-TR')];
        const year = Number(dateMatch[3]);
        if (month === undefined) continue;
        const itemDate = new Date(year, month, day, 12, 0, 0);
        if (itemDate < startOfToday) continue;

        const title = titleMatch[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim();
        if (!title || seen.has(title.toLowerCase())) continue;
        seen.add(title.toLowerCase());

        const sourceName = srcMatch ? srcMatch[1].trim() : 'DuyuruNet';
        const srcLower = sourceName.toLocaleLowerCase('tr-TR');
        const linkUrl = hrefMatch ? hrefMatch[1] : 'https://duyurunet.com/gundem/tr/tr/edirne';
        const trMonthsFull = [
          'Ocak', 'Şubat', 'Mart', 'Nisan', 'Mayıs', 'Haziran',
          'Temmuz', 'Ağustos', 'Eylül', 'Ekim', 'Kasım', 'Aralık',
        ];
        const tag =
          srcLower.includes('valili') || linkUrl.includes('edirne.gov.tr')
            ? 'Valilik'
            : srcLower.includes('belediye') || linkUrl.includes('edirne.bel.tr')
              ? 'Belediye'
              : 'Kurum';
        items.push({
          title,
          detail: `${day} ${trMonthsFull[month]} ${year} • ${sourceName}`,
          tag,
          link: linkUrl,
        });
      }
    } catch {
      // ignore network error
    }
    return items;
  }

  private async fetchLiveLocalEvents() {
    const sources = [
      { url: 'https://biletinial.com/tr-tr/tiyatro/edirne', defaultCat: 'Tiyatro' },
      { url: 'https://biletinial.com/tr-tr/muzik/edirne', defaultCat: 'Konser' },
      { url: 'https://biletinial.com/tr-tr/spor/edirne', defaultCat: 'Spor' },
    ];
    const collected: any[] = [];
    const seen = new Set<string>();

    try {
      const results = await Promise.all(
        sources.map(async (src) => {
          try {
            const res = await fetch(src.url, {
              headers: { 'User-Agent': 'Mozilla/5.0' },
            });
            if (!res.ok) return { html: '', defaultCat: src.defaultCat };
            return { html: await res.text(), defaultCat: src.defaultCat };
          } catch {
            return { html: '', defaultCat: src.defaultCat };
          }
        }),
      );

      for (const { html, defaultCat } of results) {
        if (!html) continue;
        const blocks = html.split(/<li[^>]*class="[^"]*hpv2-event-card[^"]*"[^>]*>/i).slice(1);
        for (const block of blocks) {
          const footerIdx = block.indexOf('<div class="hpv2-event-card__footer">');
          const card = footerIdx >= 0 ? block.slice(0, footerIdx + 400) : block;
          const titleMatch = card.match(/<h3>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>\s*<\/h3>/i);
          if (!titleMatch) continue;
          const href = titleMatch[1].trim();
          const title = this.decodeHtmlEntities(titleMatch[2].replace(/<[^>]*>/g, ''));
          if (
            !title ||
            title.length < 3 ||
            title.includes('[') ||
            title.includes(']') ||
            href.includes('[') ||
            href.includes(']') ||
            seen.has(title.toLowerCase())
          ) {
            continue;
          }
          seen.add(title.toLowerCase());

          const venueMatch = card.match(/<address>[\s\S]*?<span>([\s\S]*?)<\/span>/i);
          const metaMatches = [...card.matchAll(/<div class="hpv2-event-card__meta">[\s\S]*?<span>([\s\S]*?)<\/span>/gi)];
          const dateText = metaMatches.length > 1 ? this.decodeHtmlEntities(metaMatches[1][1]) : '';
          const priceMatch = card.match(/class="hpv2-event-card__price"[\s\S]*?<strong>([\s\S]*?)<\/strong>/i);

          collected.push({
            title,
            category: defaultCat,
            eventDate: dateText || 'Yakında',
            eventTime: '',
            venue: venueMatch ? this.decodeHtmlEntities(venueMatch[1]) : 'Edirne',
            priceInfo: priceMatch ? this.decodeHtmlEntities(priceMatch[1]) : '',
            ticketUrl: href.startsWith('http') ? href : `https://biletinial.com${href}`,
            description: '',
          });
        }
      }

      // TFF Resmi Edirnespor Maçları
      try {
        const tffRes = await fetch('https://www.tff.org/Default.aspx?pageId=395&kulupId=3670', {
          headers: { 'User-Agent': 'Mozilla/5.0' },
        });
        if (tffRes.ok) {
          const tffHtml = await tffRes.text();
          const rows = tffHtml.split(/<tr[^>]*>/i).slice(1);
          let tffAdded = 0;
          for (const row of rows) {
            if (!row.includes('dtgTakimMaclari')) continue;
            const t1 = row.match(/lnkTakim1[^>]*>([^<]+)<\/a>/i);
            const mac = row.match(/lnkMac[^>]*href="([^"]+)"[^>]*>([^<]+)<\/a>/i);
            const t2 = row.match(/lnkTakim2[^>]*>([^<]+)<\/a>/i);
            const dt = row.match(/lblTarih[^>]*>([^<]+)<\/span>/i);
            const st = row.match(/lblStat[^>]*>([^<]+)<\/span>/i);
            if (!t1 || !t2 || !dt) continue;
            const home = this.decodeHtmlEntities(t1[1]);
            const away = this.decodeHtmlEntities(t2[1]);
            const score = mac ? this.decodeHtmlEntities(mac[2]) : '-';
            const title = score && score !== '-' ? `${home} ${score} ${away}` : `${home} - ${away}`;
            if (seen.has(title.toLowerCase())) continue;
            seen.add(title.toLowerCase());
            collected.push({
              title,
              category: 'Spor',
              eventDate: this.decodeHtmlEntities(dt[1]),
              eventTime: '',
              venue: st ? `TFF (${this.decodeHtmlEntities(st[1])})` : 'TFF',
              priceInfo: '',
              ticketUrl: mac ? `https://www.tff.org/${mac[1].replace(/&amp;/g, '&')}` : 'https://www.tff.org/Default.aspx?pageId=395&kulupId=3670',
              description: '',
            });
            tffAdded++;
            if (tffAdded >= 5) break;
          }
        }
      } catch {
        // ignore TFF error
      }

      return collected;
    } catch {
      return [];
    }
  }

  private formatTurkishDistrict(raw: string): string {
    const clean = (raw || '').replace(/\s+/g, ' ').trim();
    if (!clean) return 'Merkez';
    return clean
      .split(' ')
      .map((w) => {
        const lower = w.toLocaleLowerCase('tr-TR');
        return lower.charAt(0).toLocaleUpperCase('tr-TR') + lower.slice(1);
      })
      .join(' ');
  }

  private formatTurkishDutyDate(isoDate?: string | null): string {
    const dt = isoDate ? new Date(`${isoDate}T12:00:00+03:00`) : new Date();
    if (Number.isNaN(dt.getTime())) return 'Bugün';
    return new Intl.DateTimeFormat('tr-TR', {
      day: 'numeric',
      month: 'long',
      weekday: 'long',
      timeZone: 'Europe/Istanbul',
    }).format(dt);
  }

  private async fetchLiveDutyPharmacies() {
    try {
      const res = await fetch('https://www.edirneeo.org.tr/nobetci-eczaneler', {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7',
          'Referer': 'https://www.edirne.bel.tr/',
        },
      });
      if (res.ok) {
        const html = await res.text();
        const dateMatch = html.match(/name=["']tarih1["'][^>]*value=["'](\d{4}-\d{2}-\d{2})["']/i);
        const dutyDate = this.formatTurkishDutyDate(dateMatch ? dateMatch[1] : null);

        const blocks = html.split(/<div[^>]*class=["'][^"']*\bnobetci\b[^"']*["'][^>]*>/i).slice(1);
        const items: any[] = [];
        for (const block of blocks) {
          const titleMatch = block.match(/<h4[^>]*>\s*<strong>([^<]+)<\/strong>\s*-\s*([^<]+)<\/h4>/i);
          if (!titleMatch) continue;
          const name = titleMatch[1].replace(/\s+/g, ' ').trim();
          const district = this.formatTurkishDistrict(titleMatch[2]);
          const addrMatch = block.match(/fa-home[^>]*><\/i>\s*([\s\S]*?)\s*<br/i);
          const address = addrMatch
            ? addrMatch[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
            : '';
          if (!name || !address) continue;

          const phoneMatch = block.match(/href=["']tel:([^"']+)["']/i);
          const mapMatch = block.match(/href=["'](https?:\/\/maps\.google\.com\/maps[^"']+)["']/i);
          items.push({
            name,
            district,
            address,
            phone: phoneMatch ? phoneMatch[1].trim() : '',
            mapUrl: mapMatch
              ? mapMatch[1].trim()
              : `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${name}, ${district}, Edirne`)}`,
            dutyDate,
          });
        }
        if (items.length > 0) {
          return items;
        }
      }
    } catch (err: any) {
      this.logger.warn(`Edirne Eczacı Odası nöbetçi eczane çekilemedi: ${err?.message || err}`);
    }
    return [];
  }

  private async ensureEdirneliDefaults() {
    const pulse = await this.prisma.newEdCityPulse.findUnique({ where: { id: 'GLOBAL' } });
    if (!pulse) {
      await this.prisma.newEdCityPulse.create({
        data: {
          id: 'GLOBAL',
          borderGates: [],
          markets: [],
          announcements: [],
        },
      });
    }
  }

  async getEdirneliHub() {
    await this.ensureEdirneliDefaults();
    const [news, events, rawPharmacies, cityPulse] = await Promise.all([
      this.prisma.webNewsItem.findMany({
        where: { isActive: true },
        orderBy: [{ pubDate: 'desc' }, { createdAt: 'desc' }],
        take: 20,
      }),
      this.prisma.newEdLocalEvent.findMany({
        where: { isActive: true },
        orderBy: [{ isAutoSynced: 'asc' }, { id: 'asc' }],
      }),
      this.prisma.newEdDutyPharmacy.findMany({
        where: { isActive: true },
        orderBy: { id: 'asc' },
      }),
      this.prisma.newEdCityPulse.findUnique({ where: { id: 'GLOBAL' } }),
    ]);

    const pharmacies = [...rawPharmacies].sort((a, b) => {
      const aM = a.district.toLowerCase() === 'merkez' ? 0 : 1;
      const bM = b.district.toLowerCase() === 'merkez' ? 0 : 1;
      return aM - bM;
    });

    return {
      news,
      events,
      pharmacies,
      cityPulse,
      weather: cityPulse?.weather || null,
      rates: cityPulse?.rates || null,
    };
  }

  // Admin CRUD: News
  async getAllNews() {
    return this.prisma.webNewsItem.findMany({
      orderBy: [{ pubDate: 'desc' }, { createdAt: 'desc' }],
      take: 50,
    });
  }
  async createNews(data: any) {
    return this.prisma.webNewsItem.create({
      data: {
        title: data.title,
        link: data.link || `https://edirnego.com/haber/${Date.now()}`,
        source: data.source || 'EdirneGO Yerel',
        contentSnippet: data.contentSnippet || '',
        pubDate: data.pubDate ? new Date(data.pubDate) : new Date(),
        isActive: data.isActive !== false,
        isManual: true,
      },
    });
  }
  async updateNews(id: number, data: any) {
    return this.prisma.webNewsItem.update({
      where: { id },
      data: {
        ...(data.title !== undefined ? { title: data.title } : {}),
        ...(data.link !== undefined ? { link: data.link } : {}),
        ...(data.source !== undefined ? { source: data.source } : {}),
        ...(data.contentSnippet !== undefined ? { contentSnippet: data.contentSnippet } : {}),
        ...(data.isActive !== undefined ? { isActive: Boolean(data.isActive) } : {}),
      },
    });
  }
  async deleteNews(id: number) {
    return this.prisma.webNewsItem.delete({ where: { id } });
  }

  // Admin CRUD: Local Events
  async getAllLocalEvents() {
    return this.prisma.newEdLocalEvent.findMany({ orderBy: { id: 'desc' } });
  }
  async createLocalEvent(data: any) {
    const { id, createdAt, updatedAt, ...payload } = data;
    return this.prisma.newEdLocalEvent.create({ data: payload });
  }
  async updateLocalEvent(id: number, data: any) {
    const { id: _id, createdAt, updatedAt, ...payload } = data;
    return this.prisma.newEdLocalEvent.update({ where: { id }, data: payload });
  }
  async deleteLocalEvent(id: number) {
    return this.prisma.newEdLocalEvent.delete({ where: { id } });
  }

  // Admin CRUD: Duty Pharmacies
  async getAllDutyPharmacies() {
    return this.prisma.newEdDutyPharmacy.findMany({ orderBy: { id: 'desc' } });
  }
  async createDutyPharmacy(data: any) {
    const { id, createdAt, updatedAt, ...payload } = data;
    return this.prisma.newEdDutyPharmacy.create({ data: payload });
  }
  async updateDutyPharmacy(id: number, data: any) {
    const { id: _id, createdAt, updatedAt, ...payload } = data;
    return this.prisma.newEdDutyPharmacy.update({ where: { id }, data: payload });
  }
  async deleteDutyPharmacy(id: number) {
    return this.prisma.newEdDutyPharmacy.delete({ where: { id } });
  }

  // Admin: City Pulse
  async getCityPulse() {
    await this.ensureEdirneliDefaults();
    return this.prisma.newEdCityPulse.findUnique({ where: { id: 'GLOBAL' } });
  }
  async updateCityPulse(data: any) {
    await this.ensureEdirneliDefaults();
    return this.prisma.newEdCityPulse.update({
      where: { id: 'GLOBAL' },
      data: {
        ...(data.borderGates !== undefined ? { borderGates: data.borderGates } : {}),
        ...(data.markets !== undefined ? { markets: data.markets } : {}),
        ...(data.announcements !== undefined ? { announcements: data.announcements } : {}),
      },
    });
  }
}
