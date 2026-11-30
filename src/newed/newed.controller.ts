import {
  Controller,
  Get,
  Post,
  Put,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  ParseIntPipe,
  UseGuards,
  UseInterceptors,
  UploadedFile,
  UploadedFiles,
  Req,
  BadRequestException,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { FileInterceptor, AnyFilesInterceptor } from '@nestjs/platform-express';
import { ApiTags, ApiBearerAuth } from '@nestjs/swagger';
import { RoleGuard } from '../auth/guards/role.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { multerStorage } from '../common/upload/upload.config';
import { NewEdService } from './newed.service';

@ApiTags('NewEdWeb')
@Controller('newed')
export class NewEdController {
  constructor(private readonly newEdService: NewEdService) {}

  // ==================== PUBLIC ENDPOINTS ====================
  @Get('site')
  getSiteSettings() {
    return this.newEdService.getSiteSettings();
  }

  @Get('places-meta')
  getAllPlaceMetas() {
    return this.newEdService.getAllPlaceMetas();
  }

  @Get('pratik')
  getActivePratikGuides() {
    return this.newEdService.getPratikGuides(true);
  }

  @Get('stories')
  getActiveLocalStories() {
    return this.newEdService.getLocalStories(true);
  }

  @Post('places/:placeId/view')
  trackPlaceView(@Param('placeId', ParseIntPipe) placeId: number) {
    return this.newEdService.trackPlaceView(placeId);
  }

  @Post('analytics/track')
  trackSitePageView(
    @Body()
    body: {
      sessionKey: string;
      visitorKey?: string;
      path: string;
      pageTitle?: string;
      referrer?: string;
      deviceType?: string;
    },
  ) {
    return this.newEdService.trackSitePageView(body);
  }

  @Get('analytics/summary')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles('ADMIN')
  getSiteAnalyticsSummary(@Query('days') days?: string) {
    return this.newEdService.getSiteAnalyticsSummary(days ? parseInt(days, 10) : 30);
  }

  // ==================== ADMIN ENDPOINTS ====================
  @Put('site')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles('ADMIN')
  updateSiteSettings(@Body() body: any) {
    return this.newEdService.updateSiteSettings(body);
  }

  @Put('places-meta/:placeId')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles('ADMIN')
  upsertPlaceMeta(@Param('placeId', ParseIntPipe) placeId: number, @Body() body: any) {
    return this.newEdService.upsertPlaceMeta(placeId, body);
  }

  @Get('pratik/all')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles('ADMIN')
  getAllPratikGuides() {
    return this.newEdService.getPratikGuides(false);
  }

  @Post('pratik')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles('ADMIN')
  createPratikGuide(@Body() body: any) {
    return this.newEdService.createPratikGuide(body);
  }

  @Put('pratik/:id')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles('ADMIN')
  updatePratikGuide(@Param('id', ParseIntPipe) id: number, @Body() body: any) {
    return this.newEdService.updatePratikGuide(id, body);
  }

  @Delete('pratik/:id')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles('ADMIN')
  deletePratikGuide(@Param('id', ParseIntPipe) id: number) {
    return this.newEdService.deletePratikGuide(id);
  }

  @Get('stories/all')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles('ADMIN')
  getAllLocalStories() {
    return this.newEdService.getLocalStories(false);
  }

  @Post('stories')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles('ADMIN')
  createLocalStory(@Body() body: any) {
    return this.newEdService.createLocalStory(body);
  }

  @Put('stories/:id')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles('ADMIN')
  updateLocalStory(@Param('id', ParseIntPipe) id: number, @Body() body: any) {
    return this.newEdService.updateLocalStory(id, body);
  }

  @Delete('stories/:id')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles('ADMIN')
  deleteLocalStory(@Param('id', ParseIntPipe) id: number) {
    return this.newEdService.deleteLocalStory(id);
  }

  @Post('seed-defaults')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles('ADMIN')
  seedDefaults(@Body() body: any) {
    return this.newEdService.seedDefaults(body);
  }

  @Post('upload')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles('ADMIN')
  @UseInterceptors(FileInterceptor('file', { storage: multerStorage }))
  uploadFile(@UploadedFile() file: Express.Multer.File) {
    if (!file) {
      throw new BadRequestException('Lütfen bir dosya seçin.');
    }
    return this.newEdService.uploadFile(file);
  }

  // ==================== PLACE APPLICATIONS ====================
  @Post('place-applications')
  createApplication(@Body() body: any, @Req() req: any) {
    if (!body?.businessName || !body?.contactName || !body?.phone) {
      throw new BadRequestException('İşletme adı, yetkili adı ve telefon zorunludur.');
    }
    return this.newEdService.createApplication(body, req?.headers?.authorization);
  }

  @Get('place-applications')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles('ADMIN')
  getApplications() {
    return this.newEdService.getApplications();
  }

  @Patch('place-applications/:id')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles('ADMIN')
  updateApplication(@Param('id', ParseIntPipe) id: number, @Body() body: any) {
    return this.newEdService.updateApplication(id, body);
  }

  @Delete('place-applications/:id')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles('ADMIN')
  deleteApplication(@Param('id', ParseIntPipe) id: number) {
    return this.newEdService.deleteApplication(id);
  }

  @Post('place-applications/:id/create-account')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles('ADMIN')
  createBusinessAccount(@Param('id', ParseIntPipe) id: number, @Body() body: any) {
    return this.newEdService.createBusinessAccountFromApplication(id, body || {});
  }

  // ==================== BUSINESS PORTAL ====================
  @Post('business/login')
  businessLogin(@Body() body: { identifier: string; password: string }) {
    if (!body?.identifier || !body?.password) {
      throw new BadRequestException('Kullanıcı adı/e-posta ve şifre zorunludur.');
    }
    return this.newEdService.businessLogin(body.identifier, body.password);
  }

  @Get('business/my-places')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'))
  getMyBusinessPlaces(@Req() req: any) {
    return this.newEdService.getMyBusinessPlaces(req.user.userId);
  }

  @Patch('business/my-places/:id')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'))
  @UseInterceptors(AnyFilesInterceptor({ storage: multerStorage }))
  updateMyBusinessPlace(
    @Req() req: any,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: any,
    @UploadedFiles() files: Express.Multer.File[],
  ) {
    const file = files?.find((f) => f.fieldname === 'file');
    const backFile = files?.find((f) => f.fieldname === 'back_file');
    const logoFile = files?.find((f) => f.fieldname === 'logo_file');
    return this.newEdService.updateMyBusinessPlace(req.user.userId, id, body, file, backFile, logoFile);
  }

  @Get('business/profile')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'))
  getMyProfile(@Req() req: any) {
    return this.newEdService.getMyProfile(req.user.userId);
  }

  @Post('business/ai-chat')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'))
  chatWithBusinessAssistant(
    @Req() req: any,
    @Body() body: { message: string; history?: Array<{ role: 'user' | 'assistant'; content: string }> },
  ) {
    return this.newEdService.chatWithBusinessAssistant(
      req.user.userId,
      body?.message,
      Array.isArray(body?.history) ? body.history : [],
    );
  }

  @Get('business/ai-settings')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles('ADMIN')
  getAiAssistantSettings() {
    return this.newEdService.getAiAssistantSettings();
  }

  @Put('business/ai-settings')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles('ADMIN')
  updateAiAssistantSettings(@Body() body: { baseUrl?: string; model?: string; apiKey?: string }) {
    return this.newEdService.updateAiAssistantSettings(body || {});
  }

  @Get('business/ai-models')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles('ADMIN')
  fetchNvidiaModels() {
    return this.newEdService.fetchNvidiaModels();
  }

  @Patch('business/profile')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'))
  updateMyProfile(@Req() req: any, @Body() body: any) {
    return this.newEdService.updateMyProfile(req.user.userId, body);
  }

  // ==================== MEMBER AUTH (NEWEDWEB) ====================
  @Post('auth/register')
  memberRegister(@Body() body: { name: string; email: string; password: string; isEdirnelim?: boolean }) {
    if (!body?.name || !body?.email || !body?.password) {
      throw new BadRequestException('Ad, e-posta ve şifre zorunludur.');
    }
    return this.newEdService.memberRegister(body);
  }

  @Post('auth/login')
  memberLogin(@Body() body: { email: string; password: string }) {
    if (!body?.email || !body?.password) {
      throw new BadRequestException('E-posta ve şifre zorunludur.');
    }
    return this.newEdService.memberLogin(body.email, body.password);
  }

  @Post('auth/google')
  memberGoogleLogin(@Body() body: any) {
    return this.newEdService.memberGoogleLogin(body);
  }

  @Get('auth/me')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'))
  getMemberMe(@Req() req: any) {
    return this.newEdService.getMemberMe(req.user.userId);
  }

  @Patch('auth/me')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'))
  updateMemberMe(@Req() req: any, @Body() body: { name?: string; isEdirnelim?: boolean }) {
    return this.newEdService.updateMemberMe(req.user.userId, body);
  }

  // ==================== EDIRNELI HUB ====================
  @Get('edirneli-hub')
  getEdirneliHub() {
    return this.newEdService.getEdirneliHub();
  }

  @Post('edirneli-sync')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles('ADMIN')
  syncEdirneliHub() {
    return this.newEdService.syncExternalEdirneliData();
  }

  // Admin: News
  @Get('news/all')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles('ADMIN')
  getAllNews() {
    return this.newEdService.getAllNews();
  }

  @Post('news')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles('ADMIN')
  createNews(@Body() body: any) {
    return this.newEdService.createNews(body);
  }

  @Put('news/:id')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles('ADMIN')
  updateNews(@Param('id', ParseIntPipe) id: number, @Body() body: any) {
    return this.newEdService.updateNews(id, body);
  }

  @Delete('news/:id')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles('ADMIN')
  deleteNews(@Param('id', ParseIntPipe) id: number) {
    return this.newEdService.deleteNews(id);
  }

  // Admin: Local Events
  @Get('events/all')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles('ADMIN')
  getAllLocalEvents() {
    return this.newEdService.getAllLocalEvents();
  }

  @Post('events')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles('ADMIN')
  createLocalEvent(@Body() body: any) {
    return this.newEdService.createLocalEvent(body);
  }

  @Put('events/:id')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles('ADMIN')
  updateLocalEvent(@Param('id', ParseIntPipe) id: number, @Body() body: any) {
    return this.newEdService.updateLocalEvent(id, body);
  }

  @Delete('events/:id')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles('ADMIN')
  deleteLocalEvent(@Param('id', ParseIntPipe) id: number) {
    return this.newEdService.deleteLocalEvent(id);
  }

  // Admin: Duty Pharmacies
  @Get('pharmacies/all')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles('ADMIN')
  getAllDutyPharmacies() {
    return this.newEdService.getAllDutyPharmacies();
  }

  @Post('pharmacies')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles('ADMIN')
  createDutyPharmacy(@Body() body: any) {
    return this.newEdService.createDutyPharmacy(body);
  }

  @Put('pharmacies/:id')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles('ADMIN')
  updateDutyPharmacy(@Param('id', ParseIntPipe) id: number, @Body() body: any) {
    return this.newEdService.updateDutyPharmacy(id, body);
  }

  @Delete('pharmacies/:id')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles('ADMIN')
  deleteDutyPharmacy(@Param('id', ParseIntPipe) id: number) {
    return this.newEdService.deleteDutyPharmacy(id);
  }

  // Admin: City Pulse
  @Get('city-pulse')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles('ADMIN')
  getCityPulse() {
    return this.newEdService.getCityPulse();
  }

  @Put('city-pulse')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles('ADMIN')
  updateCityPulse(@Body() body: any) {
    return this.newEdService.updateCityPulse(body);
  }

  // ==================== ADMIN: USERS & BUSINESS DRAFT REVIEW ====================
  @Get('users')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles('ADMIN')
  getAllUsers() {
    return this.newEdService.getAllUsers();
  }

  @Patch('users/:id')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles('ADMIN')
  updateUserByAdmin(@Param('id', ParseIntPipe) id: number, @Body() body: any) {
    return this.newEdService.updateUserByAdmin(id, body);
  }

  @Get('places/:placeId/admin-detail')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles('ADMIN')
  getAdminPlaceDetail(@Param('placeId', ParseIntPipe) placeId: number) {
    return this.newEdService.getAdminPlaceDetail(placeId);
  }

  @Put('places/:placeId/admin-publish')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles('ADMIN')
  adminSaveAndPublishPlace(@Param('placeId', ParseIntPipe) placeId: number, @Body() body: any) {
    return this.newEdService.adminSaveAndPublishPlace(placeId, body);
  }

  @Post('places/:placeId/reject-draft')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles('ADMIN')
  rejectPlaceDraft(@Param('placeId', ParseIntPipe) placeId: number, @Body() body?: { note?: string }) {
    return this.newEdService.rejectPlaceDraft(placeId, body?.note);
  }

  // ==================== EDMIN AUTO-LOGIN SSO ====================
  @Post('auth/edmin-sso')
  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'))
  createEdminSso(@Req() req: any) {
    return this.newEdService.createEdminSsoToken(req.user.userId);
  }

  @Post('auth/edmin-sso/exchange')
  exchangeEdminSso(@Body() body: { sso_token: string }) {
    return this.newEdService.exchangeEdminSsoToken(body?.sso_token);
  }
}
