import { formatCheckReport, getExpiredCount } from "./monitor.js";
import { escapeHtml } from "./telegram.js";
import { createHash, randomBytes } from "node:crypto";

const SERVICE_NAMES = {
  porkbun: "Porkbun",
  proxyline: "Proxyline",
  darkshopping: "Darkshopping",
  datalix: "Datalix",
  virustotal_domains: "Virustotal домены",
};

export class Bot {
  constructor({ storage, telegram, conversations, broadcasts, monitor, serverMonitor, identity, secretMessages, bootstrapAdminIds }) {
    this.conversations = conversations;
    this.broadcasts = broadcasts;
    this.storage = storage;
    this.telegram = telegram;
    this.monitor = monitor;
    this.serverMonitor = serverMonitor;
    this.identity = identity;
    this.secretMessages = secretMessages;
    this.bootstrapAdminIds = bootstrapAdminIds;
    this.offset = 0;
    this.pendingInputs = new Map();
    this.broadcastDrafts = new Map();
    this.broadcastsInProgress = new Set();
  }

  async startPolling() {
    for (;;) {
      try {
        const updates = await this.telegram.getUpdates(this.offset, 30);
        for (const update of updates) {
          this.offset = update.update_id + 1;
          if (update.message) await this.handleMessage(update.message);
          if (update.callback_query) await this.handleCallback(update.callback_query);
        }
      } catch (error) {
        console.error("Ошибка polling:", error.message);
        await wait(3000);
      }
    }
  }

  async handleMessage(message) {
    if (!message.chat || !message.from) return;
    const chatId = String(message.chat.id);
    if (message.chat.type !== "private" || chatId !== String(message.from.id)) return;
    await this.ensureUser(message);

    const text = (message.text || "").trim();
    let pending = this.pendingInputs.get(chatId);
    const savedForward = this.broadcasts?.getForwardDraft?.(chatId);
    if (!pending && savedForward?.stage === "title") pending = { type: "forward_title" };
    await this.recordConversation(chatId, "incoming", text, { pending: pending?.type });

    try {
      if (this.storage.getUser(chatId)?.status === "archived") {
        if (text === "/start") return await this.requestReapproval(chatId);
        return await this.sendText(chatId, "Ваш доступ к боту находится в архиве. Отправьте /start, чтобы запросить повторное подтверждение.");
      }
      if (pending?.type === "broadcast_reply" && !text.startsWith("/")) return await this.saveBroadcastReply(message, pending.id);
      if (pending?.type === "broadcast_attachments" && !text.startsWith("/")) return await this.adminOnly(chatId, message.from.id, () => this.addBroadcastAttachment(chatId, message));
      if (pending?.type === "forward_title" && !text.startsWith("/")) return await this.adminOnly(chatId, message.from.id, () => this.setForwardTitle(chatId, text));
      if ((message.forward_origin || message.forward_date || message.forward_from || message.forward_from_chat) && this.storage.getUser(chatId)?.role === "admin" && this.storage.getUser(chatId)?.status === "active") {
        return await this.offerForwardedBroadcast(chatId, message);
      }
      if (!pending && savedForward?.stage === "audience" && !text.startsWith("/")) return await this.adminOnly(chatId, message.from.id, () => this.showForwardAudience(chatId, savedForward.title));
      if (pending?.type === "broadcast_text" && !text.startsWith("/")) {
        return await this.adminOnly(chatId, message.from.id, () => this.previewBroadcast(chatId, pending.tag, messageContent(message)));
      }
      if (!text) return await this.sendText(chatId, "Для отправки файла выберите рассылку или нажмите «Ответить» под сообщением.");
      if (pending?.type === "opsvault_signup" && !text.startsWith("/")) return await this.handleOpsvaultSignup(message, pending, text);
      if (this.identity?.configured && (text === "/start" || !this.storage.getUser(message.from.id).opsvaultPrompted || this.storage.getUser(message.from.id).opsvaultLinked)) {
        const user = this.storage.getUser(message.from.id);
        let status;
        try { status = await this.identity.status(user); }
        catch (error) {
          console.error("OpsVault identity check failed:", error.message);
          if (user.status !== "active") return await this.sendText(chatId, "OpsVault временно недоступен. Попробуйте позже.");
          status = null;
        }
        if (status) {
          const shouldPrompt = text === "/start" || !user.opsvaultPrompted || user.opsvaultLinked;
          await this.storage.upsertUser({ telegramId: user.telegramId, opsvaultLinked: status.linked, opsvaultPrompted: true });
          if (!status.linked && shouldPrompt) return await this.showOpsvaultChoice(chatId, user);
        }
      }
      if (pending && !text.startsWith("/")) {
        return await this.handlePendingInput(message, pending, text);
      }

      if (text === "/start" || text === "/menu" || text === "/help") {
        if (savedForward) {
          await this.broadcasts.removeForwardDraft(chatId);
          if (pending?.type === "forward_title") this.pendingInputs.delete(chatId);
        }
        return await this.showMainMenu(chatId, message.from.id);
      }
      if (text === "/id") {
        return await this.sendText(chatId, `Ваш Telegram ID: ${chatId}`, mainMenuKeyboard());
      }

      return await this.showMainMenu(chatId, message.from.id);
    } catch (error) {
      return await this.sendText(chatId, `Ошибка: ${error.message}`, mainMenuKeyboard());
    }
  }

  async handleCallback(query) {
    const chatId = String(query.message.chat.id);
    if (query.message.chat.type !== "private" || chatId !== String(query.from.id)) return;
    const userId = String(query.from.id);
    const data = query.data;

    await this.ensureUserFromCallback(query);
    const button = query.message.reply_markup?.inline_keyboard?.flat().find((item) => item.callback_data === data);
    await this.recordConversation(chatId, "button", button?.text || "Нажата кнопка");
    await this.telegram.answerCallbackQuery(query.id);
    this.pendingInputs.delete(chatId);
    if (this.storage.getUser(userId)?.status === "archived") return await this.sendText(chatId, "Ваш доступ к боту находится в архиве. Отправьте /start, чтобы запросить повторное подтверждение.");
    if (!data.startsWith("broadcast_send:") && !data.startsWith("broadcast_remove:") && !data.startsWith("broadcast_preview:")) this.broadcastDrafts.delete(chatId);

    try {
      if (data === "ops_link") return await this.beginOpsvaultLink(chatId, userId);
      if (data === "ops_signup") return await this.beginOpsvaultSignup(chatId, userId);
      if (data === "ops_check") return await this.checkOpsvaultLink(chatId, userId);
      if (data === "ops_later") return await this.showMainMenu(chatId, userId);
      if (data === "menu") return await this.showMainMenu(chatId, userId);
      if (data === "help") return await this.showHelp(chatId, userId);
      if (data === "servers") return await this.showServers(chatId, userId);
      if (/^my_servers:\d+$/.test(data)) return await this.pageTransition(query, () => this.showServers(chatId, userId, Number(data.split(":")[1])));
      if (/^my_server:\d+(?::\d+)?$/.test(data)) {
        const [, id, page = "0"] = data.split(":");
        return await this.pageTransition(query, () => this.showPersonalServer(chatId, userId, Number(id), Number(page)));
      }
      if (data === "manual_servers") return await this.adminOnly(chatId, userId, () => this.showManualServers(chatId));
      if (data === "check_servers") return await this.checkVisibleServersNow(chatId, userId);
      if (data === "add_server") return await this.adminOnly(chatId, userId, () => this.askServerData(chatId));
      if (data.startsWith("server:")) {
        return await this.showServerCard(chatId, userId, data.slice("server:".length));
      }
      if (data.startsWith("check_server:")) {
        return await this.checkServerNow(chatId, userId, data.slice("check_server:".length));
      }
      if (data.startsWith("subscribe_server:")) {
        return await this.subscribeServer(chatId, userId, data.slice("subscribe_server:".length));
      }
      if (data.startsWith("unsubscribe_server:")) {
        return await this.unsubscribeServer(chatId, userId, data.slice("unsubscribe_server:".length));
      }
      if (data.startsWith("remove_server:")) {
        return await this.adminOnly(chatId, userId, () => this.confirmRemoveServer(chatId, data.slice("remove_server:".length)));
      }
      if (data.startsWith("confirm_remove_server:")) {
        return await this.adminOnly(chatId, userId, () => this.removeServer(chatId, data.slice("confirm_remove_server:".length)));
      }
      if (data === "my_accounts") return await this.showBuyerAccounts(chatId, userId);
      if (/^my_accounts:\d+$/.test(data)) return await this.pageTransition(query, () => this.showBuyerAccounts(chatId, userId, Number(data.split(":")[1])));
      if (/^my_group:[a-f0-9]{16}:\d+$/.test(data)) {
        const [, groupId, page] = data.split(":");
        return await this.pageTransition(query, () => this.showAccountGroup(chatId, userId, groupId, Number(page)));
      }
      if (/^my_service:\d+$/.test(data)) return await this.showPersonalService(chatId, userId, Number(data.split(":")[1]));
      if (/^totp_service:\d+$/.test(data)) return await this.requestServiceTotp(chatId, userId, Number(data.split(":")[1]));
      if (data === "monitored_accounts") return await this.showMonitoredAccounts(chatId, userId);
      if (/^secret:(service|server):\d+$/.test(data)) {
        const [, kind, id] = data.split(":");
        return await this.revealSecret(chatId, userId, kind, Number(id));
      }
      if (/^secret_confirm:[a-f0-9]{16}$/.test(data)) return await this.sendText(chatId, "Это подтверждение устарело. Откройте карточку и нажмите кнопку получения секретов.", mainMenuKeyboard());
      if (data === "check_my") return await this.runManualCheck(chatId, userId);
      if (data === "expired_my") return await this.runManualCheck(chatId, userId, null, { showExpired: true });
      if (data.startsWith("check_account:")) {
        return await this.runManualCheck(chatId, userId, data.slice("check_account:".length));
      }
      if (data.startsWith("expired_account:")) {
        return await this.runManualCheck(chatId, userId, data.slice("expired_account:".length), { showExpired: true });
      }
      if (data.startsWith("domain_alerts:")) {
        return await this.showDomainAlerts(chatId, userId, data.slice("domain_alerts:".length));
      }

      if (/^broadcast_reply:[a-f0-9]{16}$/.test(data)) return await this.askBroadcastReply(chatId, data.split(":")[1]);
      if (data === "broadcast_reply_done") return await this.sendText(chatId, "Ответ завершён.", mainMenuKeyboard());
      if (data === "forward_broadcast") return await this.adminOnly(chatId, userId, () => this.askForwardTitle(chatId));
      if (data === "forward_audience") return await this.adminOnly(chatId, userId, async () => {
        const draft = this.broadcasts?.getForwardDraft?.(chatId);
        return draft?.stage === "audience" ? this.showForwardAudience(chatId, draft.title) : this.sendText(chatId, "Черновик рассылки устарел. Перешлите сообщение снова.");
      });
      if (data === "forward_cancel") { await this.broadcasts?.removeForwardDraft?.(chatId); return await this.sendText(chatId, "Пересланное сообщение отменено.", mainMenuKeyboard()); }
      if (data === "broadcast") { await this.broadcasts?.removeForwardDraft?.(chatId); return await this.adminOnly(chatId, userId, () => this.showBroadcastMenu(chatId)); }
      if (data === "broadcast_all") return await this.adminOnly(chatId, userId, () => this.askBroadcastText(chatId, null));
      if (data === "broadcast_groups") return await this.adminOnly(chatId, userId, () => this.showBroadcastGroups(chatId, 0));
      if (/^broadcast_groups:\d+$/.test(data)) return await this.pageTransition(query, () => this.adminOnly(chatId, userId, () => this.showBroadcastGroups(chatId, Number(data.split(":")[1]))));
      if (/^broadcast_group:[a-f0-9]{16}$/.test(data)) return await this.adminOnly(chatId, userId, () => this.askBroadcastGroup(chatId, data.split(":")[1]));
      if (/^broadcast_remove:[a-f0-9]{16}:\d+$/.test(data)) {
        const [, id, index] = data.split(":");
        return await this.adminOnly(chatId, userId, () => this.removeBroadcastAttachment(chatId, id, Number(index)));
      }
      if (/^broadcast_preview:[a-f0-9]{16}$/.test(data)) return await this.adminOnly(chatId, userId, () => this.showBroadcastPreview(chatId, data.split(":")[1], true));
      if (/^broadcast_send:[a-f0-9]{16}$/.test(data)) return await this.adminOnly(chatId, userId, () => this.confirmBroadcast(chatId, data.split(":")[1]));
      if (data === "broadcast_cancel") return await this.adminOnly(chatId, userId, () => this.cancelBroadcast(chatId));
      if (/^tag_user:\d+$/.test(data)) return await this.adminOnly(chatId, userId, () => this.askUserTags(chatId, data.split(":")[1]));
      if (data === "conversation_users") return await this.adminOnly(chatId, userId, () => this.showConversationUsers(chatId, 0));
      if (/^conversation_users:\d+$/.test(data)) return await this.pageTransition(query, () => this.adminOnly(chatId, userId, () => this.showConversationUsers(chatId, Number(data.split(":")[1]))));
      if (/^conversation:\d+:\d+$/.test(data)) {
        const [, targetId, page] = data.split(":");
        return await this.pageTransition(query, () => this.adminOnly(chatId, userId, () => this.showConversation(chatId, targetId, Number(page))));
      }
      if (data === "admin") return await this.adminOnly(chatId, userId, () => this.showAdminMenu(chatId));
      if (data === "pending_users") return await this.adminOnly(chatId, userId, () => this.showPendingUsers(chatId));
      if (data.startsWith("approve:")) {
        return await this.adminOnly(chatId, userId, () => this.approveUser(chatId, data.slice("approve:".length)));
      }
      if (data === "buyers") return await this.adminOnly(chatId, userId, () => this.showBuyers(chatId));
      if (/^buyers:\d+$/.test(data)) return await this.pageTransition(query, () => this.adminOnly(chatId, userId, () => this.showBuyers(chatId, Number(data.split(":")[1]))));
      if (data === "archived_users") return await this.adminOnly(chatId, userId, () => this.showBuyers(chatId, 0, true));
      if (/^archived_users:\d+$/.test(data)) return await this.pageTransition(query, () => this.adminOnly(chatId, userId, () => this.showBuyers(chatId, Number(data.split(":")[1]), true)));
      if (/^archive_user:\d+$/.test(data)) return await this.adminOnly(chatId, userId, () => this.confirmArchiveUser(chatId, data.split(":")[1]));
      if (/^archive_confirm:\d+$/.test(data)) return await this.adminOnly(chatId, userId, () => this.archiveUser(chatId, data.split(":")[1]));
      if (data.startsWith("buyer:")) {
        return await this.adminOnly(chatId, userId, () => this.showBuyerCard(chatId, data.slice("buyer:".length)));
      }
      if (data.startsWith("add_account:")) {
        return await this.adminOnly(chatId, userId, () => this.chooseService(chatId, data.slice("add_account:".length)));
      }
      if (data.startsWith("service:")) {
        const [, buyerId, service] = data.split(":");
        return await this.adminOnly(chatId, userId, () => this.askAccountData(chatId, buyerId, service));
      }
      if (data === "all_accounts") return await this.adminOnly(chatId, userId, () => this.showAllAccounts(chatId));
      if (data.startsWith("account:")) {
        return await this.showAccountCard(chatId, userId, data.slice("account:".length));
      }
      if (data.startsWith("set_datalix_email:")) {
        return await this.askDatalixEmail(chatId, userId, data.slice("set_datalix_email:".length));
      }
      if (data.startsWith("set_balance:")) {
        return await this.askBalanceThreshold(chatId, userId, data.slice("set_balance:".length));
      }
      if (data.startsWith("set_expiry:")) {
        return await this.askExpiryThreshold(chatId, userId, data.slice("set_expiry:".length));
      }
      if (data.startsWith("remove_account:")) {
        return await this.adminOnly(chatId, userId, () => this.confirmRemoveAccount(chatId, data.slice("remove_account:".length)));
      }
      if (data.startsWith("confirm_remove_account:")) {
        return await this.adminOnly(chatId, userId, () => this.removeAccount(chatId, data.slice("confirm_remove_account:".length)));
      }

      return await this.sendText(chatId, "Не понял действие. Вернул главное меню.", mainMenuKeyboard());
    } catch (error) {
      return await this.sendText(chatId, `Ошибка: ${error.message}`, mainMenuKeyboard());
    }
  }

  async showOpsvaultChoice(chatId, user) {
    const rows = [[{ text: "Да, связать аккаунт", callback_data: "ops_link" }],
      [{ text: "Нет, создать аккаунт", callback_data: "ops_signup" }]];
    if (user.status === "active") rows.push([{ text: "Позже", callback_data: "ops_later" }]);
    return this.sendText(chatId, "У вас уже есть аккаунт OpsVault?", keyboard(rows));
  }

  async beginOpsvaultLink(chatId, userId) {
    const user = this.storage.getUser(userId);
    const result = await this.identity.start(user);
    if (result.linked) return this.checkOpsvaultLink(chatId, userId);
    return this.sendText(chatId, `Введите код ${result.code} в профиле OpsVault: https://portalwiki.club/accounts/profile/#telegram-link\nКод действует 15 минут. Не пересылайте его.`, keyboard([[{ text: "Я привязал аккаунт", callback_data: "ops_check" }]]));
  }

  async checkOpsvaultLink(chatId, userId) {
    const user = this.storage.getUser(userId);
    const result = await this.identity.status(user);
    if (!result.linked) return this.sendText(chatId, "Связь пока не подтверждена в профиле.", keyboard([[{ text: "Проверить ещё раз", callback_data: "ops_check" }, { text: "Новый код", callback_data: "ops_link" }]]));
    await this.storage.upsertUser({ telegramId: user.telegramId, opsvaultLinked: true, opsvaultDraft: null });
    if (user.status !== "active") await this.notifyAdminsAboutRequest(this.storage.getUser(userId));
    return this.sendText(chatId, `Аккаунт OpsVault ${result.username} привязан.${user.status !== "active" ? " Дождитесь подтверждения доступа к боту администратором." : ""}`, keyboard([[{ text: "Меню", callback_data: "menu" }]]));
  }

  async beginOpsvaultSignup(chatId, userId) {
    const user = this.storage.getUser(userId);
    if (!user.username) return this.sendText(chatId, "Укажите username в настройках Telegram, затем напишите /start.");
    this.pendingInputs.set(chatId, { type: "opsvault_signup", step: "username", draft: {} });
    return this.sendText(chatId, "Укажите желаемый никнейм для входа в OpsVault.");
  }

  async handleOpsvaultSignup(message, pending, text) {
    const chatId = String(message.chat.id);
    if (pending.step === "username") {
      if (!/^[\w.@+-]{1,150}$/.test(text)) return this.sendText(chatId, "Никнейм: латинские буквы, цифры и символы . @ + - _.");
      pending.draft.username = text; pending.step = "email";
      return this.sendText(chatId, "Укажите рабочую почту.");
    }
    if (pending.step === "email") {
      if (text.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text)) return this.sendText(chatId, "Укажите корректную рабочую почту.");
      pending.draft.email = text; pending.step = "description";
      return this.sendText(chatId, "Коротко напишите, чем занимаетесь в компании.");
    }
    if (!text || text.length > 255) return this.sendText(chatId, "Описание должно содержать от 1 до 255 символов.");
    pending.draft.description = text;
    this.pendingInputs.delete(chatId);
    const user = await this.storage.upsertUser({ telegramId: message.from.id, opsvaultDraft: pending.draft });
    await this.notifyAdminsAboutRequest(user);
    return this.sendText(chatId, "Анкета отправлена администратору. После подтверждения бот пришлёт логин и пароль в этот чат.");
  }

  async ensureUser(message) {
    const telegramId = String(message.from.id);
    const existing = this.storage.getUser(telegramId);
    const isBootstrapAdmin = this.bootstrapAdminIds.has(telegramId);
    const name = [message.from.first_name, message.from.last_name].filter(Boolean).join(" ");

    if (!existing) {
      const user = await this.storage.upsertUser({
        telegramId,
        username: message.from.username ?? "",
        name,
        role: isBootstrapAdmin ? "admin" : "buyer",
        status: isBootstrapAdmin ? "active" : "pending",
      });
      if (!isBootstrapAdmin && !this.identity?.configured) await this.notifyAdminsAboutRequest(user);
      return;
    }

    const patch = { telegramId, username: message.from.username ?? "", name };
    if (isBootstrapAdmin && existing.role !== "admin") {
      patch.role = "admin";
      patch.status = "active";
    }
    await this.storage.upsertUser(patch);
  }

  async ensureUserFromCallback(query) {
    await this.ensureUser({
      from: query.from,
      chat: query.message.chat,
      text: "/menu",
    });
  }

  async requestReapproval(chatId) {
    const user = this.storage.getUser(chatId);
    let status = null;
    if (this.identity?.configured) {
      try { status = await this.identity.status(user); }
      catch { return this.sendText(chatId, "Не удалось проверить OpsVault. Попробуйте отправить /start позже."); }
    }
    await this.storage.upsertUser({ telegramId: chatId, status: "pending", opsvaultLinked: Boolean(status?.linked), opsvaultPrompted: true, opsvaultDraft: null });
    if (this.identity?.configured && !status.linked) return this.showOpsvaultChoice(chatId, this.storage.getUser(chatId));
    await this.notifyAdminsAboutRequest(this.storage.getUser(chatId));
    return this.sendText(chatId, "Заявка на повторное подтверждение отправлена администратору. Дождитесь решения.");
  }

  async showMainMenu(chatId, userId) {
    const user = this.storage.getUser(userId);

    if (user?.role === "admin" && user.status === "active") {
      return this.sendText(
        chatId,
        "Главное меню администратора.\nВыберите действие кнопками ниже.",
        keyboard([
          [{ text: "Админка", callback_data: "admin" }],
          [{ text: "Мои аккаунты", callback_data: "my_accounts" }],
          [{ text: "Мои серверы", callback_data: "servers" }],
          [{ text: "Помощь", callback_data: "help" }],
        ]),
      );
    }

    if (user?.status !== "active") {
      return this.sendText(
        chatId,
        [
          "Вы зарегистрированы, но доступ еще не подтвержден администратором.",
          `Ваш Telegram ID: ${chatId}`,
          "После подтверждения я пришлю сообщение.",
        ].join("\n"),
        keyboard([[{ text: "Обновить статус", callback_data: "menu" }]]),
      );
    }

    return this.sendText(
      chatId,
      "Главное меню баера.",
      keyboard([
        [{ text: "Мои аккаунты", callback_data: "my_accounts" }],
        [{ text: "Мои серверы", callback_data: "servers" }],
        [{ text: "Помощь", callback_data: "help" }],
      ]),
    );
  }

  async showHelp(chatId, userId) {
    const user = this.storage.getUser(userId);
    const text = [
      "Бот показывает доступные вам аккаунты и серверы OpsVault и следит за состоянием подключённых сервисов.",
      "",
      "В разделе «Мои аккаунты» доступны ваши сервисы OpsVault и отдельный раздел мониторинга бота.",
      "В разделе «Мои серверы» показаны серверы по вашим правам OpsVault.",
      "Секреты выдаются по нажатию; бот попытается удалить сообщение через три минуты.",
      "Админ подтверждает пользователей, добавляет аккаунты и задает пороги уведомлений.",
      "",
      "Почти все действия доступны кнопками. Текстом нужно отправлять только API-ключи, названия и числа порогов.",
      "",
      `Ваш Telegram ID: ${chatId}`,
    ].join("\n");

    return this.sendText(chatId, text, user?.role === "admin" ? adminBackKeyboard() : mainMenuKeyboard());
  }

  async showAdminMenu(chatId) {
    const pendingCount = this.storage.listUsers().filter((user) => user.opsvaultDraft || (user.status === "pending" && (!this.identity?.configured || user.opsvaultLinked))).length;

    return this.sendText(
      chatId,
      `Админка.\nНовых заявок: ${pendingCount}`,
      keyboard([
        [{ text: `Заявки на доступ (${pendingCount})`, callback_data: "pending_users" }],
        [{ text: "Диалоги участников", callback_data: "conversation_users" }],
        [{ text: "Рассылки и группы", callback_data: "broadcast" }],
        [{ text: "Пользователи", callback_data: "buyers" }],
        [{ text: "Все аккаунты", callback_data: "all_accounts" }],
        [{ text: "Серверы", callback_data: "servers" }],
        [{ text: "Ручные серверы бота", callback_data: "manual_servers" }],
        [{ text: "Назад", callback_data: "menu" }],
      ]),
    );
  }

  async recordConversation(chatId, kind, text, options = {}) {
    try { await this.conversations?.append(chatId, kind, text, options); }
    catch { console.error("Не удалось записать событие диалога"); }
  }

  async pageTransition(query, render) {
    const result = await render();
    const button = query.message.reply_markup?.inline_keyboard?.flat().find((item) => item.callback_data === query.data);
    const previousId = query.message.message_id;
    if (button && /[←→]/u.test(button.text) && Number.isSafeInteger(previousId) && Number.isSafeInteger(result?.message_id) && previousId !== result.message_id) {
      try { await this.telegram.deleteMessage(String(query.message.chat.id), previousId); }
      catch { /* The new page remains available if Telegram cannot remove the old one. */ }
    }
    return result;
  }

  async showBroadcastMenu(chatId) {
    return this.sendText(chatId, "Рассылки: сообщение получат активные участники бота. Сначала выберите аудиторию, затем отправьте текст, файл, фото или голосовое и подтвердите отправку.", keyboard([
      [{ text: "Всем активным участникам", callback_data: "broadcast_all" }],
      [{ text: "Выбрать группу", callback_data: "broadcast_groups" }],
      [{ text: "Пользователи и теги", callback_data: "buyers" }],
      [{ text: "В админку", callback_data: "admin" }],
    ]));
  }

  allTags() {
    return [...new Set(this.storage.listUsers().flatMap((user) => Array.isArray(user.tags) ? user.tags : []))].sort((a, b) => a.localeCompare(b, "ru"));
  }

  async showBroadcastGroups(chatId, page) {
    const tags = this.allTags();
    const pages = Math.max(1, Math.ceil(tags.length / 8));
    page = Math.min(page, pages - 1);
    const rows = tags.slice(page * 8, page * 8 + 8).map((tag) => [{
      text: `${tag} (${this.broadcastRecipients(tag).length})`, callback_data: `broadcast_group:${tagId(tag)}`,
    }]);
    const nav = [];
    if (page > 0) nav.push({ text: "←", callback_data: `broadcast_groups:${page - 1}` });
    if (page + 1 < pages) nav.push({ text: "→", callback_data: `broadcast_groups:${page + 1}` });
    if (nav.length) rows.push(nav);
    const forwarded = this.broadcasts?.getForwardDraft?.(chatId);
    rows.push([{ text: "Назад", callback_data: forwarded?.stage === "audience" ? "forward_audience" : "broadcast" }]);
    return this.sendText(chatId, tags.length ? `Выберите группу (${page + 1}/${pages}). Число — активные участники.` : "Групп пока нет. Назначьте участникам теги в разделе рассылок.", keyboard(rows));
  }

  async askUserTags(chatId, targetId) {
    const user = this.storage.getUser(targetId);
    if (!user) return this.showBuyers(chatId);
    this.pendingInputs.set(chatId, { type: "broadcast_tags", targetId });
    return this.sendText(chatId, `Участник: ${formatUserShort(user)}\nТекущие теги: ${(user.tags || []).join(", ") || "нет"}\n\nВведите полный список тегов через запятую (до 10, каждый до 32 символов). Отправьте - для удаления всех тегов.`, keyboard([[{ text: "Отмена", callback_data: `buyer:${targetId}` }]]));
  }

  broadcastRecipients(tag) {
    return this.storage.listUsers().filter((user) => user.status === "active" && (!tag || (Array.isArray(user.tags) && user.tags.includes(tag))));
  }

  async askBroadcastGroup(chatId, id) {
    const tag = this.allTags().find((item) => tagId(item) === id);
    if (!tag) return this.sendText(chatId, "Группа больше не существует.", keyboard([[{ text: "К группам", callback_data: "broadcast_groups" }]]));
    return this.askBroadcastText(chatId, tag);
  }

  async offerForwardedBroadcast(chatId, message) {
    const content = messageContent(message);
    if (!content || (content.size || 0) > 20 * 1024 * 1024 || (content.text || "").length > 2900) return this.sendText(chatId, "Для рассылки перешлите текст до 2900 символов, файл, фото или голосовое до 20 МБ.");
    if (!this.broadcasts?.saveForwardDraft) return this.sendText(chatId, "Хранилище рассылок недоступно. Попробуйте позже.");
    this.pendingInputs.delete(chatId);
    await this.broadcasts.saveForwardDraft(chatId, { content, stage: "offered" });
    return this.sendText(chatId, "Создать рассылку из пересланного сообщения?", keyboard([
      [{ text: "Создать рассылку", callback_data: "forward_broadcast" }],
      [{ text: "Отмена", callback_data: "forward_cancel" }],
    ]));
  }

  async askForwardTitle(chatId) {
    const draft = this.broadcasts?.getForwardDraft?.(chatId);
    if (!draft) return this.sendText(chatId, "Пересланное сообщение не найдено. Перешлите его снова.");
    await this.broadcasts.saveForwardDraft(chatId, { ...draft, stage: "title" });
    this.pendingInputs.set(chatId, { type: "forward_title" });
    return this.sendText(chatId, "Введите заголовок или источник рассылки, например Lemonad (до 100 символов).", keyboard([[{ text: "Отмена", callback_data: "forward_cancel" }]]));
  }

  async setForwardTitle(chatId, title) {
    const draft = this.broadcasts?.getForwardDraft?.(chatId);
    if (!draft) return this.sendText(chatId, "Пересланное сообщение не найдено. Перешлите его снова.");
    if (!title || title.length > 100) return this.sendText(chatId, "Введите заголовок от 1 до 100 символов.");
    await this.broadcasts.saveForwardDraft(chatId, { ...draft, title, stage: "audience" });
    this.pendingInputs.delete(chatId);
    return this.showForwardAudience(chatId, title);
  }

  async showForwardAudience(chatId, title) {
    return this.sendText(chatId, `Заголовок: ${title}\nВыберите аудиторию.`, keyboard([
      [{ text: "Всем активным участникам", callback_data: "broadcast_all" }],
      [{ text: "Выбрать группу", callback_data: "broadcast_groups" }],
      [{ text: "Отмена", callback_data: "forward_cancel" }],
    ]));
  }

  async askBroadcastText(chatId, tag) {
    const count = this.broadcastRecipients(tag).length;
    if (!count) return this.sendText(chatId, "В выбранной аудитории нет активных участников.", keyboard([[{ text: "Назад", callback_data: "broadcast" }]]));
    this.broadcastDrafts.delete(chatId);
    const forwarded = this.broadcasts?.getForwardDraft?.(chatId);
    if (forwarded?.title) {
      const content = { ...forwarded.content, text: `${forwarded.title}\n\n${forwarded.content.text || ""}`.trim() };
      if (content.type !== "text" && content.text.length > 1024) return this.sendText(chatId, "Заголовок и подпись вместе превышают 1024 символа. Перешлите сообщение с более короткой подписью.");
      const result = await this.previewBroadcast(chatId, tag, content);
      await this.broadcasts.removeForwardDraft(chatId);
      return result;
    }
    this.pendingInputs.set(chatId, { type: "broadcast_text", tag });
    return this.sendText(chatId, `Аудитория: ${tag || "все активные участники"} (${count}).\nОтправьте текст (до 3000 символов), файл, фото или голосовое до 20 МБ. Перед отправкой будет предварительный просмотр.`, keyboard([[{ text: "Отмена", callback_data: "broadcast_cancel" }]]));
  }

  async previewBroadcast(chatId, tag, input) {
    const content = typeof input === "string" ? { type: "text", text: input } : input;
    if (!content || (content.type === "text" && (!content.text || content.text.length > 3000)) || (content.type !== "text" && content.size > 20 * 1024 * 1024)) {
      this.pendingInputs.set(chatId, { type: "broadcast_text", tag });
      return this.sendText(chatId, "Отправьте текст до 3000 символов, файл, фото или голосовое до 20 МБ.", keyboard([[{ text: "Отмена", callback_data: "broadcast_cancel" }]]));
    }
    const recipients = this.broadcastRecipients(tag).map((user) => user.telegramId).sort();
    if (!recipients.length) return this.sendText(chatId, "В выбранной аудитории больше нет активных участников.", keyboard([[{ text: "Назад", callback_data: "broadcast" }]]));
    const id = randomBytes(8).toString("hex");
    const attachments = ["document", "photo"].includes(content.type) ? [{ ...content, text: "" }] : [];
    const mainContent = attachments.length ? { type: "text", text: content.text || "" } : content;
    this.broadcastDrafts.set(chatId, { id, tag, content: mainContent, recipients, attachments });
    return this.showBroadcastPreview(chatId, id, true);
  }

  async addBroadcastAttachment(chatId, message) {
    const draft = this.broadcastDrafts.get(chatId);
    if (!draft) { this.pendingInputs.delete(chatId); return this.sendText(chatId, "Черновик устарел. Создайте рассылку заново."); }
    const content = messageContent(message);
    if (!content || !["document", "photo"].includes(content.type)) return this.sendText(chatId, "К черновику можно добавить файл или фото. Чтобы изменить текст, создайте новую рассылку.");
    if ((content.size || 0) > 20 * 1024 * 1024) return this.sendText(chatId, "Размер вложения не должен превышать 20 МБ.");
    const count = draft.attachments.filter((item) => item.type === content.type).length;
    if (count >= 3) return this.sendText(chatId, content.type === "photo" ? "Можно добавить не более трёх изображений." : "Можно добавить не более трёх файлов.");
    draft.attachments.push(content);
    draft.id = randomBytes(8).toString("hex");
    return this.showBroadcastPreview(chatId, draft.id, true);
  }

  async removeBroadcastAttachment(chatId, id, index) {
    const draft = this.broadcastDrafts.get(chatId);
    if (!draft || draft.id !== id || !draft.attachments[index]) {
      if (draft) this.pendingInputs.set(chatId, { type: "broadcast_attachments" });
      return this.sendText(chatId, "Этот предпросмотр устарел. Используйте последний предпросмотр.");
    }
    draft.attachments.splice(index, 1);
    draft.id = randomBytes(8).toString("hex");
    return this.showBroadcastPreview(chatId, draft.id, true);
  }

  async showBroadcastPreview(chatId, id, showMedia = false) {
    const draft = this.broadcastDrafts.get(chatId);
    if (!draft || draft.id !== id) {
      if (draft) this.pendingInputs.set(chatId, { type: "broadcast_attachments" });
      return this.sendText(chatId, "Этот предпросмотр устарел. Используйте последний предпросмотр.");
    }
    this.pendingInputs.set(chatId, { type: "broadcast_attachments" });
    const { contents, separateText } = broadcastContents(draft);
    const names = draft.attachments.map((item, index) => `${index + 1}. ${item.type === "photo" ? "Изображение" : "Файл"}${item.name ? `: ${item.name}` : ""}`);
    const rows = draft.attachments.map((item, index) => [{
      text: `Удалить ${index + 1}: ${item.type === "photo" ? "изображение" : "файл"}${item.name ? ` ${item.name.slice(0, 30)}` : ""}`,
      callback_data: `broadcast_remove:${draft.id}:${index}`,
    }]);
    rows.push([{ text: `Отправить (${draft.recipients.length})`, callback_data: `broadcast_send:${draft.id}` }]);
    rows.push([{ text: "Отмена", callback_data: "broadcast_cancel" }]);
    const warning = separateText ? "\nДлинный текст будет отдельным сообщением: подпись Telegram ограничена 1024 символами." : "";
    await this.sendText(chatId, `Предпросмотр рассылки\nАудитория: ${draft.tag || "все активные участники"}\nПолучателей: ${draft.recipients.length}\n\nВложения: ${names.length ? `\n${names.join("\n")}` : "нет"}\n\nМожно добавить до 3 файлов и 3 изображений.${warning}\nНиже — как получатели увидят рассылку.`, contents.length && showMedia ? undefined : keyboard(rows), true);
    if (showMedia) {
      for (let index = 0; index < contents.length; index += 1) {
        await this.telegram.sendContent(chatId, contents[index], index === contents.length - 1 ? { reply_markup: keyboard(rows) } : {});
      }
    }
  }

  async askBroadcastReply(chatId, id) {
    const item = this.broadcasts?.get(id);
    const user = this.storage.getUser(chatId);
    if (!item || user?.status !== "active" || !item.recipients.includes(chatId)) return this.sendText(chatId, "Ответ на эту рассылку недоступен.");
    this.pendingInputs.set(chatId, { type: "broadcast_reply", id });
    return this.sendText(chatId, "Отправьте текст, файл, фото или голосовое до 20 МБ. Можно отправить несколько сообщений; затем нажмите «Готово».", keyboard([[{ text: "Готово", callback_data: "broadcast_reply_done" }]]));
  }

  async saveBroadcastReply(message, id) {
    const chatId = String(message.from.id);
    const item = this.broadcasts?.get(id);
    const sender = this.storage.getUser(chatId);
    if (!item || sender?.status !== "active" || !item.recipients.includes(chatId)) {
      this.pendingInputs.delete(chatId);
      return this.sendText(chatId, "Ответ на эту рассылку недоступен.");
    }
    const content = messageContent(message);
    if (!content || (content.size || 0) > 20 * 1024 * 1024 || (content.text || "").length > 3000) return this.sendText(chatId, "Поддерживаются текст до 3000 символов, файл, фото или голосовое до 20 МБ.");
    const reply = await this.broadcasts.addReply(id, chatId, content);
    const author = this.storage.getUser(item.authorId);
    try {
      if (author?.status !== "active" || (!item.fromPortal && author.role !== "admin")) throw new Error("Автор недоступен");
      await this.sendText(item.authorId, `Ответ на рассылку от ${formatUserShort(sender)}\nРассылка: ${id}`, undefined, true);
      await this.telegram.sendContent(item.authorId, content);
    } catch {
      await this.broadcasts.markReply(reply, "failed");
      return this.sendText(chatId, "Ответ сохранён, но отправить автору не удалось. Сообщите администратору.", keyboard([[{ text: "Готово", callback_data: "broadcast_reply_done" }]]));
    }
    await this.broadcasts.markReply(reply, "delivered");
    return this.sendText(chatId, "Ответ сохранён и отправлен автору рассылки.", keyboard([[{ text: "Готово", callback_data: "broadcast_reply_done" }]]));
  }

  async cancelBroadcast(chatId) {
    this.broadcastDrafts.delete(chatId);
    this.pendingInputs.delete(chatId);
    await this.broadcasts?.removeForwardDraft?.(chatId);
    return this.sendText(chatId, "Рассылка отменена.", keyboard([[{ text: "К рассылкам", callback_data: "broadcast" }]]));
  }

  async confirmBroadcast(chatId, id) {
    const draft = this.broadcastDrafts.get(chatId);
    if (!draft || draft.id !== id) {
      if (draft) this.pendingInputs.set(chatId, { type: "broadcast_attachments" });
      return this.sendText(chatId, "Предпросмотр устарел или рассылка уже отправлена. Используйте последний предпросмотр.");
    }
    if (draft.content.type === "text" && !draft.content.text && !draft.attachments.length) {
      this.pendingInputs.set(chatId, { type: "broadcast_attachments" });
      return this.sendText(chatId, "Добавьте хотя бы одно вложение или создайте рассылку с текстом.");
    }
    if (this.broadcastsInProgress.has(chatId)) return this.sendText(chatId, "Предыдущая рассылка ещё выполняется.");
    const current = this.broadcastRecipients(draft.tag).map((user) => user.telegramId).sort();
    if (JSON.stringify(current) !== JSON.stringify(draft.recipients)) {
      this.broadcastDrafts.delete(chatId);
      return this.sendText(chatId, "Состав аудитории изменился. Создайте рассылку заново, чтобы проверить получателей.", keyboard([[{ text: "К рассылкам", callback_data: "broadcast" }]]));
    }
    if (!this.broadcasts) return this.sendText(chatId, "Хранилище рассылок недоступно.");
    await this.broadcasts.create(draft, chatId);
    this.broadcastDrafts.delete(chatId);
    this.pendingInputs.delete(chatId);
    this.broadcastsInProgress.add(chatId);
    void this.deliverBroadcast(chatId, draft).catch(() => console.error("Не удалось завершить рассылку"));
    return this.sendText(chatId, `Рассылка началась. Получателей: ${draft.recipients.length}. После завершения пришлю результат.`);
  }

  async deliverBroadcast(chatId, draft) {
    let delivered = 0, failed = 0, skipped = 0, incomplete = 0;
    try {
      for (const id of draft.recipients) {
        const sender = this.storage.getUser(chatId);
        if (sender?.status !== "active" || (!draft.fromPortal && sender.role !== "admin")) break;
        const user = this.storage.getUser(id);
        if (!user || user.status !== "active" || (draft.tag && !user.tags?.includes(draft.tag))) { skipped++; continue; }
        try {
          await this.broadcasts.addRecipient(draft.id, id);
          const { contents } = broadcastContents(draft);
          await this.sendBroadcastContent(id, contents[0], { reply_markup: keyboard([[{ text: "Ответить", callback_data: `broadcast_reply:${draft.id}` }]]) });
          let attachmentFailed = false;
          for (const attachment of contents.slice(1)) {
            try { await this.sendBroadcastContent(id, attachment, { reply_markup: keyboard([[{ text: "Ответить", callback_data: `broadcast_reply:${draft.id}` }]]) }); }
            catch { attachmentFailed = true; }
          }
          if (attachmentFailed) incomplete++;
          else delivered++;
        }
        catch { await this.broadcasts.removeRecipient(draft.id, id); failed++; }
        await wait(50);
      }
      const record = this.broadcasts.get(draft.id);
      if (record) {
        record.counts = { delivered, failed, skipped, incomplete };
        record.status = !delivered && (failed || incomplete || skipped) ? "failed" : failed || incomplete || delivered + skipped < draft.recipients.length ? "partial" : "sent";
        await this.broadcasts.save?.();
      }
      const sender = this.storage.getUser(chatId);
      if (sender?.status === "active" && (draft.fromPortal || sender.role === "admin")) {
        try { await this.sendText(chatId, `Рассылка завершена.\nДоставлено Telegram: ${delivered}\nНе удалось доставить: ${failed}\nНе все вложения доставлены: ${incomplete}\nПропущено (доступ или тег изменился): ${skipped}`, sender.role === "admin" ? keyboard([[{ text: "К рассылкам", callback_data: "broadcast" }]]) : undefined); }
        catch { /* Delivery status is already saved even if the notification fails. */ }
      }
    } finally { this.broadcastsInProgress.delete(chatId); }
  }

  async sendBroadcastContent(chatId, content, extra) {
    if (content.localFile && !content.fileId) {
      const uploadBytes = await this.broadcasts.readFile(content.localFile);
      return this.telegram.sendContent(chatId, { ...content, uploadBytes }, extra);
    }
    return this.telegram.sendContent(chatId, content, extra);
  }

  async showConversationUsers(chatId, page) {
    if (!this.conversations) return this.sendText(chatId, "Журнал диалогов недоступен.", adminBackKeyboard());
    const users = [...this.storage.listUsers()].sort((a, b) => (a.username || a.telegramId).localeCompare(b.username || b.telegramId));
    const pages = Math.max(1, Math.ceil(users.length / 8));
    page = Math.min(page, pages - 1);
    const rows = users.slice(page * 8, page * 8 + 8).map((user) => [{
      text: `${user.username ? `@${user.username}` : (user.name || user.telegramId)} (${this.conversations.list(user.telegramId).length})`,
      callback_data: `conversation:${user.telegramId}:0`,
    }]);
    const navigation = [];
    if (page > 0) navigation.push({ text: "←", callback_data: `conversation_users:${page - 1}` });
    if (page + 1 < pages) navigation.push({ text: "→", callback_data: `conversation_users:${page + 1}` });
    if (navigation.length) rows.push(navigation);
    rows.push([{ text: "В админку", callback_data: "admin" }]);
    return this.sendText(chatId, `Диалоги участников: страница ${page + 1} из ${pages}.\nИстория ведётся с момента включения, хранится 30 дней (до 2000 событий на человека).\nПроизвольный текст и секреты скрыты. Сообщения о пароле OpsVault отправляет напрямую, поэтому здесь их нет.`, keyboard(rows), true);
  }

  async showConversation(chatId, targetId, page) {
    const user = this.storage.getUser(targetId);
    if (!user || !this.conversations) return this.showConversationUsers(chatId, 0);
    const events = this.conversations.list(targetId);
    const pages = Math.max(1, Math.ceil(events.length / 4));
    page = Math.min(page, pages - 1);
    const lines = events.slice(page * 4, page * 4 + 4).map((event) => {
      const label = event.kind === "incoming" ? "Участник" : event.kind === "button" ? "Кнопка" : event.failed ? "Бот: ошибка доставки" : "Бот";
      return `${new Date(event.at).toLocaleString("ru-RU", { timeZone: "Europe/Moscow" })} · ${label}\n${event.text.slice(0, 700)}`;
    });
    const nav = [];
    if (page > 0) nav.push({ text: "← Новее", callback_data: `conversation:${targetId}:${page - 1}` });
    if (page + 1 < pages) nav.push({ text: "Старее →", callback_data: `conversation:${targetId}:${page + 1}` });
    const rows = nav.length ? [nav] : [];
    rows.push([{ text: "К участникам", callback_data: "conversation_users" }]);
    const title = user.username ? `@${user.username}` : (user.name || user.telegramId);
    return this.sendText(chatId, `Диалог ${title} · ${page + 1}/${pages} (МСК)\n\n${lines.join("\n\n") || "Событий пока нет."}`, keyboard(rows), true);
  }

  async showPendingUsers(chatId) {
    const users = this.storage.listUsers().filter((user) => user.opsvaultDraft || (user.status === "pending" && (!this.identity?.configured || user.opsvaultLinked)));
    if (!users.length) return this.sendText(chatId, "Новых заявок нет.", adminBackKeyboard());

    return this.sendText(
      chatId,
      ["Заявки на доступ:", ...users.map((user) => {
        const draft = user.opsvaultDraft;
        return draft ? `${formatUserShort(user)} — OpsVault: ${draft.username}, ${draft.email}, ${draft.description}` : `${formatUserShort(user)} — аккаунт OpsVault привязан`;
      })].join("\n"),
      keyboard([
        ...users.map((user) => [
          {
            text: `Подтвердить ${formatUserShort(user)}`,
            callback_data: `approve:${user.telegramId}`,
          },
        ]),
        [{ text: "Назад", callback_data: "admin" }],
      ]),
    );
  }

  async approveUser(chatId, telegramId) {
    const existing = this.storage.getUser(telegramId);
    if (existing?.status === "archived") return this.sendText(chatId, "Пользователь в архиве. Сначала он должен отправить /start и запросить повторное подтверждение.", adminBackKeyboard());
    if (this.identity?.configured && existing?.opsvaultLinked && !existing.opsvaultDraft) {
      const current = (await this.inspectOpsvaultUsers([existing])).get(String(telegramId));
      if (!current) return this.sendText(chatId, "Не удалось проверить связь с OpsVault. Попробуйте позже.", adminBackKeyboard());
      if (current.status !== "linked") {
        await this.storage.upsertUser({ telegramId, opsvaultLinked: false });
        return this.sendText(chatId, current.status === "inactive" ? "Связанный аккаунт OpsVault недоступен. Проверьте его статус в OpsVault." : "Связь с OpsVault больше не подтверждена. Пользователь должен заново привязать аккаунт.", adminBackKeyboard());
      }
    }
    if (this.identity?.configured && existing?.opsvaultDraft) {
      const status = await this.identity.status(existing);
      const result = status.linked ? { created: true, delivered: true, username: status.username } : await this.identity.register(existing);
      if (!result.created) throw new Error("OpsVault не подтвердил создание аккаунта.");
      await this.storage.upsertUser({ telegramId, opsvaultLinked: true, opsvaultDraft: null, opsvaultApprovedBy: String(chatId), opsvaultApprovedAt: new Date().toISOString() });
      if (!result.delivered) {
        await this.storage.setUserRole(telegramId, "buyer");
        return this.sendText(chatId, `Аккаунт ${result.username} создан, но Telegram не подтвердил доставку пароля. Нужна повторная смена пароля.`, adminBackKeyboard());
      }
    }
    if (this.identity?.configured && (!existing || (!existing.opsvaultLinked && !existing.opsvaultDraft))) throw new Error("Сначала сотрудник должен связать аккаунт или заполнить анкету.");
    if (!existing) {
      await this.storage.upsertUser({ telegramId, role: "buyer", status: "active" });
    } else {
      await this.storage.setUserRole(telegramId, existing.role === "admin" ? "admin" : "buyer");
    }

    await this.safeNotify(
      telegramId,
      "Доступ подтвержден. Теперь вы можете пользоваться ботом.",
      keyboard([
        [{ text: "Открыть меню", callback_data: "menu" }],
        [{ text: "Мои аккаунты", callback_data: "my_accounts" }],
      ]),
    );

    return this.sendText(
      chatId,
      `Пользователь ${telegramId} подтвержден. Я отправил ему уведомление.`,
      adminBackKeyboard(),
    );
  }

  async inspectOpsvaultUsers(users) {
    if (!users.length || !this.identity?.configured || !this.identity.inspect) return new Map();
    try {
      const result = await this.identity.inspect(users);
      if (!Array.isArray(result.users)) return new Map();
      return new Map(result.users.filter((item) => ["linked", "unlinked", "inactive"].includes(item.status)).map((item) => [String(item.telegram_id), item]));
    } catch { return new Map(); }
  }

  async showBuyers(chatId, page = 0, archived = false) {
    const users = this.storage.listUsers().filter((user) => (user.status === "archived") === archived).sort((a, b) => (a.username || a.name || a.telegramId).localeCompare(b.username || b.name || b.telegramId, "ru"));
    const pages = Math.max(1, Math.ceil(users.length / 8));
    page = Math.min(page, pages - 1);
    const visibleUsers = users.slice(page * 8, page * 8 + 8);
    const statuses = await this.inspectOpsvaultUsers(visibleUsers);
    const rows = visibleUsers.map((user) => [{
      text: `${opsvaultStatusIcon(statuses.get(user.telegramId))} ${formatUserShort(user)}${user.role === "admin" ? " (админ бота)" : ""}${user.status === "pending" && !archived ? " (ожидает подтверждения)" : user.status !== "active" && !archived ? " (доступ отключён)" : ""}`, callback_data: `buyer:${user.telegramId}`,
    }]);
    const nav = [];
    const prefix = archived ? "archived_users" : "buyers";
    if (page > 0) nav.push({ text: "←", callback_data: `${prefix}:${page - 1}` });
    if (page + 1 < pages) nav.push({ text: "→", callback_data: `${prefix}:${page + 1}` });
    if (nav.length) rows.push(nav);
    if (!archived) rows.push([{ text: "Пользователи в архиве", callback_data: "archived_users" }]);
    rows.push([{ text: "Назад", callback_data: archived ? "buyers" : "admin" }]);
    return this.sendText(chatId, `${archived ? "Пользователи в архиве" : "Пользователи"} (${page + 1}/${pages}):\n✅ OpsVault подключён · ❌ не подключён · ⛔ аккаунт недоступен`, keyboard(rows));
  }

  async showBuyerCard(chatId, buyerId) {
    const buyer = this.storage.getUser(buyerId);
    if (!buyer) throw new Error("Пользователь не найден.");

    const accounts = this.storage.listAccounts({ buyerTelegramId: buyerId });
    const status = (await this.inspectOpsvaultUsers([buyer])).get(buyer.telegramId);
    const rows = [
      [{ text: "Изменить теги", callback_data: `tag_user:${buyer.telegramId}` }],
      [{ text: "Добавить аккаунт", callback_data: `add_account:${buyer.telegramId}` }],
      ...accounts.map((account) => [{ text: accountLabel(account), callback_data: `account:${account.id}` }]),
    ];
    if (buyer.status !== "archived" && buyer.telegramId !== String(chatId) && !this.bootstrapAdminIds.has(buyer.telegramId)) rows.push([{ text: "В архив", callback_data: `archive_user:${buyer.telegramId}` }]);
    rows.push([{ text: "Назад", callback_data: buyer.status === "archived" ? "archived_users" : "buyers" }]);
    return this.sendText(
      chatId,
      [`Пользователь: ${formatUserShort(buyer)}`, `ID: ${buyer.telegramId}`, `Роль в боте: ${buyer.role === "admin" ? "администратор" : "пользователь"}`, `Статус бота: ${buyer.status === "active" ? "активен" : buyer.status === "archived" ? "в архиве" : "ожидает подтверждения"}`, `OpsVault: ${opsvaultStatusText(status)}`, `Теги: ${(buyer.tags || []).join(", ") || "нет"}`, `Аккаунтов: ${accounts.length}`].join("\n"),
      keyboard(rows),
    );
  }

  async confirmArchiveUser(chatId, targetId) {
    const user = this.storage.getUser(targetId);
    if (!user || user.status === "archived") return this.showBuyers(chatId);
    if (targetId === String(chatId) || this.bootstrapAdminIds.has(targetId)) return this.sendText(chatId, "Нельзя отправить в архив себя или основного администратора.", adminBackKeyboard());
    return this.sendText(chatId, `Отправить ${formatUserShort(user)} в архив? Доступ к боту отключится. После /start пользователь сможет запросить повторное подтверждение. Аккаунт OpsVault не изменится.`, keyboard([
      [{ text: "Да, в архив", callback_data: `archive_confirm:${targetId}` }],
      [{ text: "Отмена", callback_data: `buyer:${targetId}` }],
    ]));
  }

  async archiveUser(chatId, targetId) {
    const user = this.storage.getUser(targetId);
    if (!user || user.status === "archived") return this.showBuyers(chatId);
    if (targetId === String(chatId) || this.bootstrapAdminIds.has(targetId)) return this.sendText(chatId, "Нельзя отправить в архив себя или основного администратора.", adminBackKeyboard());
    await this.storage.upsertUser({ telegramId: targetId, status: "archived", opsvaultDraft: null });
    this.pendingInputs.delete(targetId);
    this.broadcastDrafts.delete(targetId);
    return this.sendText(chatId, `${formatUserShort(user)} отправлен в архив.`, keyboard([[{ text: "Пользователи", callback_data: "buyers" }, { text: "Архив", callback_data: "archived_users" }]]));
  }

  async chooseService(chatId, buyerId) {
    return this.sendText(
      chatId,
      "Какой сервис добавить пользователю?",
      keyboard([
        [{ text: "Proxyline", callback_data: `service:${buyerId}:proxyline` }],
        [{ text: "Porkbun", callback_data: `service:${buyerId}:porkbun` }],
        [{ text: "Darkshopping", callback_data: `service:${buyerId}:darkshopping` }],
        [{ text: "Datalix", callback_data: `service:${buyerId}:datalix` }],
        [{ text: "Virustotal домены", callback_data: `service:${buyerId}:virustotal_domains` }],
        [{ text: "Назад", callback_data: `buyer:${buyerId}` }],
      ]),
    );
  }

  async askAccountData(chatId, buyerId, service) {
    this.pendingInputs.set(String(chatId), { type: "add_account", buyerId, service });
    const example = getAccountInputExample(service);

    return this.sendText(
      chatId,
      [
        `Добавляем ${SERVICE_NAMES[service]}.`,
        "Отправьте данные одним сообщением:",
        example,
        "",
        "Название лучше писать без пробелов, например proxyline_main.",
      ].join("\n"),
      keyboard([[{ text: "Отмена", callback_data: `buyer:${buyerId}` }]]),
    );
  }

  async showAllAccounts(chatId) {
    const accounts = this.storage.listAccounts();
    if (!accounts.length) return this.sendText(chatId, "Аккаунтов пока нет.", adminBackKeyboard());

    return this.sendText(
      chatId,
      "Все аккаунты:",
      keyboard([
        ...accounts.map((account) => [{ text: accountLabel(account), callback_data: `account:${account.id}` }]),
        [{ text: "Назад", callback_data: "admin" }],
      ]),
    );
  }

  async personalResources(userId) {
    const user = this.storage.getUser(userId);
    if (!user || user.status !== "active") throw new Error("Доступ к боту ещё не подтверждён.");
    if (!this.identity?.configured) throw new Error("Связь с OpsVault не настроена.");
    const data = await this.identity.resources(user);
    if (!Array.isArray(data.services) || !Array.isArray(data.servers)) throw new Error("Не удалось получить данные OpsVault.");
    return data;
  }

  async showServers(chatId, userId, page = 0) {
    const { servers } = await this.personalResources(userId);
    const pages = Math.max(1, Math.ceil(servers.length / 8));
    page = Math.min(page, pages - 1);
    const rows = servers.slice(page * 8, page * 8 + 8).map((server) => [{
      text: `${String(server.name).slice(0, 60)} (${server.host})`, callback_data: `my_server:${server.id}`,
    }]);
    const nav = [];
    if (page > 0) nav.push({ text: "←", callback_data: `my_servers:${page - 1}` });
    if (page + 1 < pages) nav.push({ text: "→", callback_data: `my_servers:${page + 1}` });
    if (nav.length) rows.push(nav);
    rows.push([{ text: "Назад", callback_data: "menu" }]);
    return this.sendText(chatId, servers.length ? `Мои серверы OpsVault (${page + 1}/${pages}):` : "У вас нет доступных серверов в OpsVault.", keyboard(rows));
  }

  async showManualServers(chatId) {
    const servers = this.storage.listServers().filter((server) => !server.opsvaultId);
    const rows = servers.map((server) => [{ text: `${serverStatusIcon(server)} ${server.name} (${server.host})`, callback_data: `server:${server.id}` }]);
    rows.push([{ text: "Добавить сервер", callback_data: "add_server" }]);
    rows.push([{ text: "В админку", callback_data: "admin" }]);
    return this.sendText(chatId, servers.length ? "Ручные серверы бота:" : "Ручных серверов бота нет.", keyboard(rows));
  }

  async showPersonalServer(chatId, userId, serverId, page = 0) {
    const { servers } = await this.personalResources(userId);
    const server = servers.find((item) => item.id === serverId);
    if (!server) return this.sendText(chatId, "Сервер не найден или доступ отозван.", keyboard([[{ text: "Мои серверы", callback_data: "servers" }]]));
    const monitored = this.storage.listServers().find((item) => item.opsvaultId === serverId);
    const accounts = Array.isArray(server.accounts) ? server.accounts : [];
    const pages = Math.max(1, Math.ceil(accounts.length / 8));
    page = Math.min(page, pages - 1);
    const rows = accounts.slice(page * 8, page * 8 + 8).map((account) => [{
      text: `Получить доступ: ${String(account.type).slice(0, 40)} #${account.id}`, callback_data: `secret:server:${account.id}`,
    }]);
    const nav = [];
    if (page > 0) nav.push({ text: "←", callback_data: `my_server:${serverId}:${page - 1}` });
    if (page + 1 < pages) nav.push({ text: "→", callback_data: `my_server:${serverId}:${page + 1}` });
    if (nav.length) rows.push(nav);
    if (monitored) {
      rows.push([{ text: "Проверить сейчас", callback_data: `check_server:${monitored.id}` }]);
      const subscribed = (monitored.subscribers ?? []).includes(String(userId));
      rows.push([{ text: subscribed ? "Отписаться от алертов" : "Подписаться на алерты", callback_data: `${subscribed ? "unsubscribe_server" : "subscribe_server"}:${monitored.id}` }]);
    }
    rows.push([{ text: "Открыть в OpsVault", url: `https://portalwiki.club/vault/servers/?server=${serverId}` }]);
    rows.push([{ text: "Мои серверы", callback_data: "servers" }]);
    return this.sendText(chatId, [`Сервер: ${server.name}`, `Host: ${server.host}`, `SSH-порт: ${server.port}`, `Доступы: ${page + 1}/${pages}`, monitored ? `Статус: ${formatServerStatus(monitored)}` : "Мониторинг бота для этого сервера не настроен."].join("\n"), keyboard(rows));
  }

  async canAccessMonitoredServer(userId, server, resources = null) {
    const user = this.storage.getUser(userId);
    if (!user || user.status !== "active" || !server) return false;
    if (!server.opsvaultId) return user.role === "admin";
    const data = resources || await this.personalResources(userId);
    return data.servers.some((item) => item.id === server.opsvaultId);
  }

  async showServerCard(chatId, userId, serverId) {
    const user = this.storage.getUser(userId);
    const server = this.storage.getServer(serverId);
    if (user.status !== "active") return this.sendText(chatId, "Доступ еще не подтвержден.", mainMenuKeyboard());
    if (!await this.canAccessMonitoredServer(userId, server)) return this.sendText(chatId, "Сервер не найден или доступ отозван.", mainMenuKeyboard());

    const isAdmin = user.role === "admin";
    const isSubscribed = (server.subscribers ?? []).includes(String(userId));
    const rows = [[{ text: "Проверить сейчас", callback_data: `check_server:${server.id}` }]];
    if (isSubscribed) {
      rows.push([{ text: "Отписаться от алертов", callback_data: `unsubscribe_server:${server.id}` }]);
    } else {
      rows.push([{ text: "Подписаться на алерты", callback_data: `subscribe_server:${server.id}` }]);
    }
    if (isAdmin && !server.opsvaultId) {
      rows.push([{ text: "Удалить сервер", callback_data: `remove_server:${server.id}` }]);
    }
    rows.push([{ text: "Назад", callback_data: server.opsvaultId ? `my_server:${server.opsvaultId}` : "manual_servers" }]);

    return this.sendText(
      chatId,
      [
        `Сервер: ${server.name}`,
        `Host: ${server.host}`,
        `Статус: ${formatServerStatus(server)}`,
        `Подписчиков: ${(server.subscribers ?? []).length}`,
        server.lastCheckedAt ? `Последняя проверка: ${formatDateTime(server.lastCheckedAt)}` : "Еще не проверялся",
        server.lastError ? `Последняя ошибка: ${server.lastError}` : null,
      ]
        .filter(Boolean)
        .join("\n"),
      keyboard(rows),
    );
  }

  async askServerData(chatId) {
    this.pendingInputs.set(String(chatId), { type: "add_server" });
    return this.sendText(
      chatId,
      [
        "Отправьте сервер одним сообщением:",
        "Название IP_или_HOST",
        "",
        "Например:",
        "proxy-1 192.0.2.10",
      ].join("\n"),
      keyboard([[{ text: "Отмена", callback_data: "manual_servers" }]]),
    );
  }

  async subscribeServer(chatId, userId, serverId) {
    const user = this.storage.getUser(userId);
    if (user.status !== "active") return this.sendText(chatId, "Доступ еще не подтвержден.", mainMenuKeyboard());
    if (!await this.canAccessMonitoredServer(userId, this.storage.getServer(serverId))) return this.sendText(chatId, "Сервер не найден или доступ отозван.", mainMenuKeyboard());
    await this.storage.subscribeServer(serverId, userId);
    return this.sendText(
      chatId,
      "Подписка включена. Если сервер упадет или восстановится, вы получите уведомление.",
      keyboard([[{ text: "К серверу", callback_data: `server:${serverId}` }]]),
    );
  }

  async unsubscribeServer(chatId, userId, serverId) {
    const user = this.storage.getUser(userId);
    if (user.status !== "active") return this.sendText(chatId, "Доступ еще не подтвержден.", mainMenuKeyboard());
    if (!await this.canAccessMonitoredServer(userId, this.storage.getServer(serverId))) return this.sendText(chatId, "Сервер не найден или доступ отозван.", mainMenuKeyboard());
    await this.storage.unsubscribeServer(serverId, userId);
    return this.sendText(
      chatId,
      "Подписка отключена.",
      keyboard([[{ text: "К серверу", callback_data: `server:${serverId}` }]]),
    );
  }

  async confirmRemoveServer(chatId, serverId) {
    const server = this.storage.getServer(serverId);
    if (!server || server.opsvaultId) return this.sendText(chatId, "Ручной сервер не найден.", keyboard([[{ text: "В админку", callback_data: "admin" }]]));
    return this.sendText(
      chatId,
      `Удалить сервер?\n${server.name}\n${server.host}`,
      keyboard([
        [{ text: "Да, удалить", callback_data: `confirm_remove_server:${server.id}` }],
        [{ text: "Отмена", callback_data: `server:${server.id}` }],
      ]),
    );
  }

  async checkServerNow(chatId, userId, serverId) {
    const user = this.storage.getUser(userId);
    const server = this.storage.getServer(serverId);
    if (user.status !== "active") return this.sendText(chatId, "Доступ еще не подтвержден.", mainMenuKeyboard());
    if (!await this.canAccessMonitoredServer(userId, server)) return this.sendText(chatId, "Сервер не найден или доступ отозван.", mainMenuKeyboard());

    await this.sendText(chatId, "Пингую сервер...");
    const result = await this.serverMonitor.checkServer(server);
    return this.sendText(
      chatId,
      [
        `Сервер: ${server.name}`,
        `Host: ${server.host}`,
        `Статус: ${formatPingResultStatus(result.status)}`,
        result.error ? `Ошибка: ${result.error}` : null,
      ]
        .filter(Boolean)
        .join("\n"),
      keyboard([[{ text: "К серверу", callback_data: `server:${server.id}` }]]),
    );
  }

  async checkVisibleServersNow(chatId, userId) {
    const user = this.storage.getUser(userId);
    if (user.status !== "active") return this.sendText(chatId, "Доступ еще не подтвержден.", mainMenuKeyboard());

    const resources = await this.personalResources(userId);
    const servers = this.storage.listServers().filter((server) => {
      const permitted = server.opsvaultId ? resources.servers.some((item) => item.id === server.opsvaultId) : user.role === "admin";
      return permitted && (user.role === "admin" || (server.subscribers ?? []).includes(String(userId)));
    });

    if (!servers.length) {
      return this.sendText(
        chatId,
        user.role === "admin"
          ? "Серверов пока нет."
          : "У вас нет серверов в подписке. Откройте сервер и нажмите «Подписаться на алерты».",
        keyboard([[{ text: "К серверам", callback_data: "servers" }]]),
      );
    }

    await this.sendText(chatId, "Пингую серверы...");
    const results = [];
    for (const server of servers) {
      results.push(await this.serverMonitor.checkServer(server));
    }

    return this.sendText(
      chatId,
      [
        "Результат проверки серверов:",
        "",
        ...results.map((result, index) => {
          const status = formatPingResultStatus(result.status);
          const error = result.error ? `\n   ${result.error}` : "";
          return `${index + 1}. ${result.server.name} (${result.server.host}) — ${status}${error}`;
        }),
      ].join("\n"),
      keyboard([[{ text: "К серверам", callback_data: "servers" }]]),
    );
  }

  async removeServer(chatId, serverId) {
    const existing = this.storage.getServer(serverId);
    if (!existing || existing.opsvaultId) return this.sendText(chatId, "Ручной сервер не найден.", keyboard([[{ text: "В админку", callback_data: "admin" }]]));
    const server = await this.storage.removeServer(serverId);
    return this.sendText(chatId, `Сервер удален: ${server.name}`, keyboard([[{ text: "К серверам", callback_data: "servers" }]]));
  }

  async showBuyerAccounts(chatId, userId, page = 0) {
    let services;
    try { ({ services } = await this.personalResources(userId)); }
    catch {
      return this.sendText(chatId, "Не удалось получить аккаунты OpsVault. Проверьте связь с OpsVault и попробуйте позже.", keyboard([
        [{ text: "Связать OpsVault", callback_data: "ops_link" }],
        [{ text: "Мониторинг аккаунтов бота", callback_data: "monitored_accounts" }],
        [{ text: "В меню", callback_data: "menu" }],
      ]));
    }
    const groups = personalServiceGroups(services);
    const pages = Math.max(1, Math.ceil(groups.length / 8));
    page = Math.min(page, pages - 1);
    const rows = groups.slice(page * 8, page * 8 + 8).map((group) => [{
      text: `${group.name.slice(0, 70)} (${group.services.length})`, callback_data: `my_group:${group.id}:0`,
    }]);
    const nav = [];
    if (page > 0) nav.push({ text: "←", callback_data: `my_accounts:${page - 1}` });
    if (page + 1 < pages) nav.push({ text: "→", callback_data: `my_accounts:${page + 1}` });
    if (nav.length) rows.push(nav);
    rows.push([{ text: "Мониторинг аккаунтов бота", callback_data: "monitored_accounts" }]);
    rows.push([{ text: "Назад", callback_data: "menu" }]);
    return this.sendText(chatId, groups.length ? `Мои аккаунты OpsVault · выберите группу (${page + 1}/${pages}):` : "У вас нет доступных аккаунтов сервисов в OpsVault.", keyboard(rows));
  }

  async showAccountGroup(chatId, userId, groupId, page = 0) {
    let services;
    try { ({ services } = await this.personalResources(userId)); }
    catch { return this.sendText(chatId, "Не удалось получить аккаунты OpsVault. Попробуйте позже.", keyboard([[{ text: "К группам", callback_data: "my_accounts" }]])); }
    const group = personalServiceGroups(services).find((item) => item.id === groupId);
    if (!group) return this.sendText(chatId, "Группа недоступна или список аккаунтов изменился.", keyboard([[{ text: "К группам", callback_data: "my_accounts" }]]));
    const pages = Math.max(1, Math.ceil(group.services.length / 8));
    page = Math.min(page, pages - 1);
    const rows = group.services.slice(page * 8, page * 8 + 8).map((service) => [{
      text: String(service.name).slice(0, 90), callback_data: `my_service:${service.id}`,
    }]);
    const nav = [];
    if (page > 0) nav.push({ text: "←", callback_data: `my_group:${group.id}:${page - 1}` });
    if (page + 1 < pages) nav.push({ text: "→", callback_data: `my_group:${group.id}:${page + 1}` });
    if (nav.length) rows.push(nav);
    rows.push([{ text: "К группам", callback_data: "my_accounts" }]);
    return this.sendText(chatId, `${group.name} · выберите аккаунт (${page + 1}/${pages}):`, keyboard(rows));
  }

  async showPersonalService(chatId, userId, serviceId) {
    const { services } = await this.personalResources(userId);
    const service = services.find((item) => item.id === serviceId);
    if (!service) return this.sendText(chatId, "Аккаунт не найден или доступ отозван.", keyboard([[{ text: "Мои аккаунты", callback_data: "my_accounts" }]]));
    const group = personalServiceGroups(services).find((item) => item.services.some((account) => account.id === serviceId));
    return this.sendText(chatId, `Аккаунт: ${service.name}\nТип: ${service.type}`, keyboard([
      [{ text: "Получить логин и пароль", callback_data: `secret:service:${service.id}` }],
      ...(service.has_totp ? [[{ text: "Получить код 2FA", callback_data: `totp_service:${service.id}` }]] : []),
      [{ text: "Открыть в OpsVault", url: `https://portalwiki.club/vault/accounts/?account=${service.id}` }],
      [{ text: "К группе", callback_data: group ? `my_group:${group.id}:0` : "my_accounts" }],
    ]));
  }

  async requestServiceTotp(chatId, userId, id) {
    const user = this.storage.getUser(userId);
    if (!user || user.status !== "active" || !this.secretMessages) return this.sendText(chatId, "Безопасная выдача временно недоступна.", mainMenuKeyboard());
    let result;
    const requestedAt = Date.now();
    try { result = await this.identity.totp(user, id); }
    catch { return this.sendText(chatId, "Не удалось получить код 2FA. Проверьте доступ и настройку аккаунта в OpsVault.", mainMenuKeyboard()); }
    if (!/^\d{6}$/.test(result?.code) || !Number.isInteger(result.remaining) || result.remaining < 1 || result.remaining > 30) return this.sendText(chatId, "Код 2FA временно недоступен.", mainMenuKeyboard());
    let current;
    try { current = await this.personalResources(userId); }
    catch { return this.sendText(chatId, "Не удалось повторно проверить доступ. Код не отправлен.", mainMenuKeyboard()); }
    if (!current.services.some((item) => item.id === id && item.has_totp)) return this.sendText(chatId, "Доступ к аккаунту или 2FA отозван. Код не отправлен.", mainMenuKeyboard());
    const seconds = Math.floor((requestedAt + result.remaining * 1000 - Date.now()) / 1000);
    if (seconds < 1) return this.sendText(chatId, "Срок кода истёк. Запросите новый.", mainMenuKeyboard());
    let message;
    try {
      message = await this.telegram.sendMessage(chatId, `Код 2FA: <code>${result.code}</code>\nДействует до ${seconds} сек. Бот удалит сообщение после истечения срока.`, { skipConversationLog: true, protect_content: true, reply_markup: keyboard([[{ text: "Скопировать 2FA", copy_text: { text: result.code } }], [{ text: "Запросить 2FA ещё раз", callback_data: `totp_service:${id}` }]]) });
    } catch { return this.sendText(chatId, "Не удалось отправить код 2FA.", mainMenuKeyboard()); }
    try { await this.secretMessages.add(chatId, message?.message_id, Math.max(requestedAt + result.remaining * 1000 - Date.now(), 1)); }
    catch {
      try { if (message?.message_id) await this.telegram.deleteMessage(chatId, message.message_id); } catch {}
      return this.sendText(chatId, "Не удалось запланировать удаление кода. Удалите сообщение вручную, если оно осталось в чате.", mainMenuKeyboard());
    }
  }

  async revealSecret(chatId, userId, kind, id) {
    const user = this.storage.getUser(userId);
    if (!user || user.status !== "active" || !this.secretMessages) return this.sendText(chatId, "Безопасная выдача временно недоступна.", mainMenuKeyboard());
    let result;
    try { result = await this.identity.secret(user, kind, id); }
    catch { return this.sendText(chatId, "Не удалось получить секреты. Проверьте доступ к аккаунту в OpsVault и повторите попытку.", mainMenuKeyboard()); }
    const credentials = result?.credentials;
    if (!credentials || typeof credentials.login !== "string" || typeof credentials.password !== "string" || (credentials.ssh_key !== undefined && typeof credentials.ssh_key !== "string")) throw new Error("Секреты временно недоступны.");
    let current;
    try { current = await this.personalResources(userId); }
    catch { return this.sendText(chatId, "Не удалось повторно проверить доступ. Секреты не отправлены.", mainMenuKeyboard()); }
    const stillAllowed = kind === "service" ? current.services.some((item) => item.id === id) : current.servers.some((server) => Array.isArray(server.accounts) && server.accounts.some((account) => account.id === id));
    if (!stillAllowed) return this.sendText(chatId, "Доступ к аккаунту отозван. Секреты не отправлены.", mainMenuKeyboard());
    const hasTotp = kind === "service" && current.services.some((item) => item.id === id && item.has_totp);
    const text = [`Логин: ${credentials.login || "не указан"}`, `Пароль: ${credentials.password || "не указан"}`, credentials.ssh_key ? `SSH-ключ:\n${credentials.ssh_key}` : null].filter(Boolean).join("\n");
    if (text.length > 16000) return this.sendText(chatId, "Секрет слишком длинный для отправки. Откройте аккаунт в OpsVault.", mainMenuKeyboard());
    const parts = splitSecret(text, 2500);
    for (let index = 0; index < parts.length; index += 1) {
      const body = `${parts.length > 1 ? `Часть ${index + 1}/${parts.length}\n` : ""}${parts[index]}\n\nСообщение будет удалено примерно через три минуты.`;
      const formatted = escapeHtml(body).replace(/(^|\n)(Логин|Пароль): ([^\n]+)/g, (_match, prefix, label, value) => `${prefix}${label}: <code>${value}</code>`);
      let message;
      const options = { skipConversationLog: true, protect_content: true };
      const buttons = [];
      if (index === 0) {
        if (credentials.login && credentials.login.length <= 256) buttons.push([{ text: "Скопировать логин", copy_text: { text: credentials.login } }]);
        if (credentials.password && credentials.password.length <= 256) buttons.push([{ text: "Скопировать пароль", copy_text: { text: credentials.password } }]);
      }
      if (hasTotp && index === parts.length - 1) buttons.push([{ text: "Запросить 2FA ещё раз", callback_data: `totp_service:${id}` }]);
      if (buttons.length) options.reply_markup = keyboard(buttons);
      try { message = await this.telegram.sendMessage(chatId, formatted, options); }
      catch { return this.sendText(chatId, "Не удалось отправить все части секретов. Уже отправленные части будут удалены; проверьте чат.", mainMenuKeyboard()); }
      try { await this.secretMessages.add(chatId, message?.message_id); }
      catch {
        try { if (message?.message_id) await this.telegram.deleteMessage(chatId, message.message_id); } catch {}
        return this.sendText(chatId, "Не удалось запланировать удаление секретов. Проверьте и удалите сообщение вручную, если оно осталось в чате.", mainMenuKeyboard());
      }
    }
    if (hasTotp) await this.requestServiceTotp(chatId, userId, id);
  }

  async showMonitoredAccounts(chatId, userId) {
    const user = this.storage.getUser(userId);
    if (user.status !== "active") return this.sendText(chatId, "Доступ еще не подтвержден.", mainMenuKeyboard());

    const accounts = this.storage.listAccounts({ buyerTelegramId: user.telegramId });
    if (!accounts.length) {
      return this.sendText(chatId, "За вами пока не закреплены аккаунты.", mainMenuKeyboard());
    }

    return this.sendText(
      chatId,
      "Ваши аккаунты:",
      keyboard([
        ...accounts.map((account) => [{ text: accountLabel(account), callback_data: `account:${account.id}` }]),
        [{ text: "Проверить все", callback_data: "check_my" }],
        [{ text: "Назад", callback_data: "menu" }],
      ]),
    );
  }

  async showAccountCard(chatId, userId, accountId) {
    const account = this.storage.getAccount(accountId);
    if (!account) throw new Error("Аккаунт не найден.");
    const user = this.storage.getUser(userId);
    const isOwner = user?.status === "active" && account.buyerTelegramId === String(userId);
    const isAdmin = user?.role === "admin" && user.status === "active";

    if (!isOwner && !isAdmin) {
      return this.sendText(chatId, "Этот аккаунт вам не доступен.", mainMenuKeyboard());
    }

    const buttons = [[{ text: "Проверить сейчас", callback_data: `check_account:${account.id}` }]];
    if (isOwner) {
      if (account.balanceThreshold !== null) {
        buttons.push([{ text: "Настроить баланс", callback_data: `set_balance:${account.id}` }]);
      }
      if (account.service !== "virustotal_domains") {
        buttons.push([{ text: "Настроить срок", callback_data: `set_expiry:${account.id}` }]);
      }
    }
    if (account.service === "datalix" && (isOwner || isAdmin) && user?.status === "active") {
      buttons.push([{ text: "Почта входа Datalix", callback_data: `set_datalix_email:${account.id}` }]);
    }
    if (isAdmin) {
      buttons.push([{ text: "Удалить аккаунт", callback_data: `remove_account:${account.id}` }]);
    }
    buttons.push([{ text: "Назад", callback_data: isAdmin && !isOwner ? `buyer:${account.buyerTelegramId}` : "my_accounts" }]);

    return this.sendText(
      chatId,
      [
        accountLabel(account),
        `ID: ${account.id}`,
        `Баер: ${account.buyerTelegramId}`,
        account.service === "datalix" ? `Почта входа: ${account.loginEmail || "не указана"}` : null,
        account.service === "virustotal_domains"
          ? `Проверка: раз в день, вручную — по кнопке`
          : `Порог баланса: ${account.balanceThreshold ?? "не задан"}`,
        account.service === "virustotal_domains"
          ? null
          : `Уведомлять за: ${account.expiryThresholdDays ?? "не задано"} дн.`,
      ].filter(Boolean).join("\n"),
      keyboard(buttons),
    );
  }

  ensureDatalixEmailAccess(userId, accountId) {
    const user = this.storage.getUser(userId);
    const account = this.storage.getAccount(accountId);
    if (!account || account.service !== "datalix") throw new Error("Аккаунт Datalix не найден.");
    if (user?.status !== "active" || (account.buyerTelegramId !== String(userId) && user.role !== "admin")) {
      throw new Error("Настроить почту может только владелец аккаунта или администратор.");
    }
    return account;
  }

  async askDatalixEmail(chatId, userId, accountId) {
    this.ensureDatalixEmailAccess(userId, accountId);
    this.pendingInputs.set(String(chatId), { type: "set_datalix_email", accountId, ownerId: String(userId) });
    return this.sendText(chatId, "Отправьте почту, с которой входите в аккаунт Datalix. Чтобы удалить сохранённый адрес, отправьте -.", keyboard([[{ text: "Отмена", callback_data: `account:${accountId}` }]]));
  }

  async askBalanceThreshold(chatId, userId, accountId) {
    this.ensureAccountOwner(userId, accountId);
    this.pendingInputs.set(String(chatId), { type: "set_balance", accountId, ownerId: String(userId) });
    return this.sendText(
      chatId,
      "Отправьте число: при каком балансе присылать уведомление.\nНапример: 50",
      keyboard([[{ text: "Отмена", callback_data: `account:${accountId}` }]]),
    );
  }

  async askExpiryThreshold(chatId, userId, accountId) {
    this.ensureAccountOwner(userId, accountId);
    this.pendingInputs.set(String(chatId), { type: "set_expiry", accountId, ownerId: String(userId) });
    return this.sendText(
      chatId,
      "Отправьте число дней до окончания, когда нужно прислать уведомление.\nНапример: 7",
      keyboard([[{ text: "Отмена", callback_data: `account:${accountId}` }]]),
    );
  }

  async handlePendingInput(message, pending, text) {
    const chatId = String(message.chat.id);
    this.pendingInputs.delete(chatId);

    if (pending.type === "broadcast_tags" || pending.type === "broadcast_text") {
      return this.adminOnly(chatId, message.from.id, async () => {
        if (pending.type === "broadcast_text") return this.previewBroadcast(chatId, pending.tag, text);
        const user = this.storage.getUser(pending.targetId);
        if (!user) return this.showBuyers(chatId);
        const tags = text === "-" ? [] : [...new Set(text.split(",").map((tag) => tag.trim().toLocaleLowerCase("ru-RU")).filter(Boolean))];
        if ((text !== "-" && !tags.length) || tags.length > 10 || tags.some((tag) => tag.length > 32 || !/^[\p{L}\p{N}_ -]+$/u.test(tag))) {
          this.pendingInputs.set(chatId, pending);
          return this.sendText(chatId, "Введите до 10 тегов через запятую: буквы, цифры, пробел, дефис или подчёркивание; каждый до 32 символов. Для удаления отправьте -.", keyboard([[{ text: "Отмена", callback_data: `buyer:${pending.targetId}` }]]));
        }
        await this.storage.upsertUser({ telegramId: pending.targetId, tags });
        return this.showBuyerCard(chatId, pending.targetId);
      });
    }

    if (pending.type === "add_server") {
      if (this.storage.getUser(message.from.id)?.role !== "admin" || this.storage.getUser(message.from.id)?.status !== "active") return this.sendText(chatId, "Этот раздел доступен только администратору.", mainMenuKeyboard());
      const [name, host] = text.split(/\s+/);
      if (!name || !host) {
        await this.sendText(chatId, "Не хватает данных. Нужно: Название IP_или_HOST", keyboard([[{ text: "К серверам", callback_data: "servers" }]]));
        return this.askServerData(chatId);
      }

      const server = await this.storage.addServer({ name, host });
      return this.sendText(
        chatId,
        `Сервер добавлен.\n${server.name}\n${server.host}`,
        keyboard([[{ text: "Открыть сервер", callback_data: `server:${server.id}` }]]),
      );
    }

    if (pending.type === "add_account") {
      const [name, apiKey, secretApiKey] = text.split(/\s+/);
      if (!name || !apiKey || (requiresSecondApiKey(pending.service) && !secretApiKey)) {
        await this.sendText(chatId, "Не хватает данных. Попробуйте еще раз.", adminBackKeyboard());
        return this.askAccountData(chatId, pending.buyerId, pending.service);
      }

      if (pending.service === "datalix" && secretApiKey && !isEmail(secretApiKey)) {
        await this.sendText(chatId, "Проверьте почту входа и повторите ввод.", adminBackKeyboard());
        return this.askAccountData(chatId, pending.buyerId, pending.service);
      }
      const account = await this.storage.addAccount({
        buyerTelegramId: pending.buyerId,
        service: pending.service,
        name,
        credentials: buildAccountCredentials(pending.service, apiKey, secretApiKey),
        loginEmail: pending.service === "datalix" ? secretApiKey || "" : "",
      });

      return this.sendText(
        chatId,
        `Аккаунт добавлен.\n${accountLabel(account)}\nID: ${account.id}`,
        keyboard([[{ text: "Открыть аккаунт", callback_data: `account:${account.id}` }]]),
      );
    }

    if (pending.type === "set_datalix_email") {
      const account = this.ensureDatalixEmailAccess(message.from.id, pending.accountId);
      if (pending.ownerId !== String(message.from.id)) throw new Error("Действие принадлежит другому пользователю.");
      const email = text === "-" ? "" : text.trim();
      if (email && !isEmail(email)) return this.askDatalixEmail(chatId, message.from.id, account.id);
      await this.storage.updateAccount(account.id, { loginEmail: email });
      return this.sendText(chatId, email ? `Почта входа Datalix сохранена: ${email}` : "Почта входа удалена.", keyboard([[{ text: "К аккаунту", callback_data: `account:${account.id}` }]]));
    }

    if (pending.type === "set_balance") {
      this.ensureAccountOwner(message.from.id, pending.accountId);
      const amount = Number(text.replace(",", "."));
      if (!Number.isFinite(amount)) throw new Error("Нужно отправить число.");
      await this.storage.updateAccount(pending.accountId, { balanceThreshold: amount });
      return this.sendText(
        chatId,
        `Порог баланса сохранен: ${amount}.`,
        keyboard([[{ text: "К аккаунту", callback_data: `account:${pending.accountId}` }]]),
      );
    }

    if (pending.type === "set_expiry") {
      this.ensureAccountOwner(message.from.id, pending.accountId);
      const days = Number.parseInt(text, 10);
      if (!Number.isInteger(days) || days < 0) throw new Error("Нужно отправить целое число дней.");
      await this.storage.updateAccount(pending.accountId, { expiryThresholdDays: days });
      return this.sendText(
        chatId,
        `Порог срока сохранен: ${days} дн.`,
        keyboard([[{ text: "К аккаунту", callback_data: `account:${pending.accountId}` }]]),
      );
    }
  }

  ensureAccountOwner(userId, accountId) {
    const account = this.storage.getAccount(accountId);
    if (!account) throw new Error("Аккаунт не найден.");
    if (account.buyerTelegramId !== String(userId)) {
      throw new Error("Пороги уведомлений может менять только владелец аккаунта.");
    }
    return account;
  }

  async removeAccount(chatId, accountId) {
    const account = this.storage.getAccount(accountId);
    if (!account) throw new Error("Аккаунт не найден.");
    await this.storage.removeAccount(accountId);
    return this.sendText(chatId, `Аккаунт удален: ${accountLabel(account)}`, adminBackKeyboard());
  }

  async confirmRemoveAccount(chatId, accountId) {
    const account = this.storage.getAccount(accountId);
    if (!account) throw new Error("Аккаунт не найден.");

    return this.sendText(
      chatId,
      `Удалить аккаунт?\n${accountLabel(account)}\nID: ${account.id}`,
      keyboard([
        [{ text: "Да, удалить", callback_data: `confirm_remove_account:${account.id}` }],
        [{ text: "Отмена", callback_data: `account:${account.id}` }],
      ]),
    );
  }

  async runManualCheck(chatId, userId, accountId = null, options = {}) {
    const user = this.storage.getUser(userId);
    if (user.status !== "active") return this.sendText(chatId, "Доступ еще не подтвержден.", mainMenuKeyboard());

    const accounts =
      user.role === "admin"
        ? this.storage.listAccounts({ accountId })
        : this.storage
            .listAccounts({ buyerTelegramId: user.telegramId })
            .filter((account) => !accountId || account.id === accountId);

    if (!accounts.length) return this.sendText(chatId, "Подходящих аккаунтов нет.", mainMenuKeyboard());

    await this.sendText(chatId, options.showExpired ? "Собираю истекшие..." : "Проверяю...");
    const reports = [];
    for (const account of accounts) {
      reports.push(...(await this.monitor.checkAll({
        accountId: account.id,
        force: true,
        onProgress: (event) => this.sendManualCheckProgress(chatId, event),
      })));
    }

    const expiredCount = reports.reduce((sum, report) => sum + getExpiredCount(report), 0);
    const domainAlertAccount = reports.find((report) => (report.snapshot?.domainAlerts ?? []).length > 0)?.account;
    return this.sendText(
      chatId,
      reports.map((report) => formatCheckReport(report, { showExpired: options.showExpired })).join("\n\n"),
      checkResultKeyboard({
        accountId,
        showExpired: options.showExpired,
        expiredCount,
        domainAlertAccountId: domainAlertAccount?.id,
        domainAlertCount: domainAlertAccount?.lastDomainSecurityAlerts?.length,
      }),
    );
  }

  async showDomainAlerts(chatId, userId, accountId) {
    const account = this.storage.getAccount(accountId);
    if (!account) throw new Error("Аккаунт не найден.");

    const user = this.storage.getUser(userId);
    const isOwner = account.buyerTelegramId === String(userId);
    const isAdmin = user?.role === "admin" && user.status === "active";
    if (!isOwner && !isAdmin) return this.sendText(chatId, "Этот аккаунт вам не доступен.", mainMenuKeyboard());

    const alerts = account.lastDomainSecurityAlerts ?? [];
    if (!alerts.length) {
      return this.sendText(
        chatId,
        "Актуальных проблемных доменов по последней проверке нет.",
        keyboard([[{ text: "К аккаунту", callback_data: `account:${account.id}` }]]),
      );
    }

    await this.sendText(
      chatId,
      `Проблемные домены по последней проверке: ${alerts.length}`,
      keyboard([[{ text: "К аккаунту", callback_data: `account:${account.id}` }]]),
    );

    for (const domain of alerts) {
      await this.safeNotify(chatId, formatDomainAlertDetails(account, domain));
    }
  }

  async adminOnly(chatId, userId, action) {
    const user = this.storage.getUser(userId);
    if (user?.role !== "admin" || user.status !== "active") {
      return this.sendText(chatId, "Этот раздел доступен только администратору.", mainMenuKeyboard());
    }
    return action();
  }

  async sendText(chatId, text, replyMarkup = undefined, skipConversationLog = false) {
    const extra = { ...(replyMarkup ? { reply_markup: replyMarkup } : {}), skipConversationLog };
    return this.telegram.sendMessage(chatId, escapeHtml(text), extra);
  }

  async safeNotify(chatId, text, replyMarkup = undefined) {
    try {
      await this.sendText(chatId, text, replyMarkup);
    } catch (error) {
      console.error(`Не удалось отправить сообщение ${chatId}:`, error.message);
    }
  }

  async sendManualCheckProgress(chatId, event) {
    if (event.account?.service !== "virustotal_domains") return;
    const text = formatManualCheckProgress(event);
    if (text) await this.safeNotify(chatId, text);
  }

  async notifyAdminsAboutRequest(user) {
    const admins = this.storage
      .listUsers()
      .filter((admin) => admin.role === "admin" && admin.status === "active");
    const text = [
      "Новая заявка на доступ",
      `Пользователь: ${formatUserShort(user)}`,
      `Telegram ID: ${user.telegramId}`,
      user.opsvaultDraft ? `Новый OpsVault: ${user.opsvaultDraft.username}\nПочта: ${user.opsvaultDraft.email}\nРоль: ${user.opsvaultDraft.description}` : "Аккаунт OpsVault привязан",
    ].join("\n");
    const markup = keyboard([
      [{ text: "Подтвердить", callback_data: `approve:${user.telegramId}` }],
      [{ text: "Все заявки", callback_data: "pending_users" }],
    ]);
    await Promise.all(admins.map((admin) => this.safeNotify(admin.telegramId, text, markup)));
  }
}

function keyboard(inlineKeyboard) {
  return { inline_keyboard: inlineKeyboard };
}

function personalServiceGroups(services) {
  const candidates = services.map((service) => {
    const linked = String(service.group_name || "").trim();
    const name = linked || String(service.name || "Аккаунт").split(/\s*[·•]\s*/u)[0].trim() || "Аккаунт";
    const base = linked ? name : name.replace(/\s+(?:№|#)?\d+$/u, "").trim() || name;
    return { service, linked, name, base };
  });
  const counts = new Map();
  for (const item of candidates) {
    const key = item.base.toLocaleLowerCase("ru-RU");
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const groups = new Map();
  for (const item of candidates) {
    const baseKey = item.base.toLocaleLowerCase("ru-RU");
    const name = item.linked || counts.get(baseKey) > 1 ? item.base : item.name;
    const key = name.toLocaleLowerCase("ru-RU");
    if (!groups.has(key)) groups.set(key, { name, id: createHash("sha256").update(key).digest("hex").slice(0, 16), services: [] });
    groups.get(key).services.push(item.service);
  }
  return [...groups.values()].sort((a, b) => a.name.localeCompare(b.name, "ru"));
}

function tagId(tag) {
  return createHash("sha256").update(tag).digest("hex").slice(0, 16);
}

function splitSecret(text, limit) {
  const parts = [];
  let rest = text;
  while (rest.length) {
    let end = Math.min(limit, rest.length);
    if (end < rest.length && /[\uD800-\uDBFF]/.test(rest[end - 1])) end -= 1;
    parts.push(rest.slice(0, end));
    rest = rest.slice(end);
  }
  return parts;
}

function opsvaultStatusIcon(status) {
  return ({ linked: "✅", unlinked: "❌", inactive: "⛔" })[status?.status] || "❔";
}

function opsvaultStatusText(status) {
  if (status?.status === "linked") return `подключён${status.username ? ` (${status.username})` : ""}`;
  if (status?.status === "inactive") return `аккаунт недоступен${status.username ? ` (${status.username})` : ""}`;
  if (status?.status === "unlinked") return "не подключён";
  return "неизвестно — не удалось проверить";
}

function mainMenuKeyboard() {
  return keyboard([[{ text: "В меню", callback_data: "menu" }]]);
}

function adminBackKeyboard() {
  return keyboard([[{ text: "Назад в админку", callback_data: "admin" }]]);
}

function checkResultKeyboard({ accountId, showExpired, expiredCount, domainAlertAccountId = null, domainAlertCount = 0 }) {
  const rows = [];
  if (domainAlertAccountId) {
    rows.push([
      {
        text: `Посмотреть проблемные домены${domainAlertCount ? ` (${domainAlertCount})` : ""}`,
        callback_data: `domain_alerts:${domainAlertAccountId}`,
      },
    ]);
  }
  if (!showExpired && expiredCount > 0) {
    rows.push([
      {
        text: `Показать истекшие (${expiredCount})`,
        callback_data: accountId ? `expired_account:${accountId}` : "expired_my",
      },
    ]);
  }
  if (showExpired) {
    rows.push([
      {
        text: "К актуальным",
        callback_data: accountId ? `check_account:${accountId}` : "check_my",
      },
    ]);
  }
  rows.push([{ text: "В меню", callback_data: "menu" }]);
  return keyboard(rows);
}

function accountLabel(account) {
  return `${SERVICE_NAMES[account.service] ?? account.service}: ${account.name}`;
}

function isEmail(value) {
  return value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function getAccountInputExample(service) {
  if (service === "porkbun") return "Название API_KEY SECRET_KEY";
  if (service === "datalix") return "Название API_KEY ПОЧТА_ВХОДА (почта необязательна)";
  if (service === "virustotal_domains") return "Название VIRUSTOTAL_API_KEY OPSVAULT_API_KEY";
  return "Название API_KEY";
}

function requiresSecondApiKey(service) {
  return service === "porkbun" || service === "virustotal_domains";
}

function buildAccountCredentials(service, apiKey, secretApiKey = "") {
  if (service === "porkbun") {
    return { apiKey, secretApiKey };
  }
  if (service === "datalix") {
    return { apiKey, baseUrl: "https://backend.datalix.de/v1" };
  }
  if (service === "virustotal_domains") {
    return { apiKey, opsvaultApiKey: secretApiKey };
  }
  return { apiKey, secretApiKey: "", baseUrl: "" };
}

function formatManualCheckProgress(event) {
  const accountName = event.account?.name ?? "аккаунт";
  if (event.type === "domains.load_started") {
    return `${accountName}: загружаю домены из OpsVault.`;
  }
  if (event.type === "domains.accepted") {
    if (event.total === 0) return `${accountName}: активных Porkbun-доменов для проверки нет.`;
    return `${accountName}: принято на проверку ${event.total} доменов. Размер пачки: ${event.batchSize}, пачек: ${event.totalBatches}.`;
  }
  if (event.type === "batch.started") {
    return `${accountName}: пачка ${event.batchNumber}/${event.totalBatches} принята на проверку (${event.size} дом.).`;
  }
  if (event.type === "batch.finished") {
    return `${accountName}: пачка ${event.batchNumber}/${event.totalBatches} прошла.\nПроверено: ${event.checked}/${event.total}\nПроблем: ${event.problems}\nОшибок после ретраев: ${event.errors}`;
  }
  if (event.type === "batch.waiting") {
    return `${accountName}: жду ${event.waitSeconds} сек. до следующей пачки, чтобы не превысить лимит VirusTotal.`;
  }
  return null;
}

function formatDomainAlertDetails(account, domain) {
  return [
    "Alert: проблема с доменом в VirusTotal",
    `Сервис: ${SERVICE_NAMES[account.service] ?? account.service}`,
    `Аккаунт: ${account.name}`,
    `Домен: ${domain.label}`,
    `Статистика: malicious ${domain.stats.malicious}, suspicious ${domain.stats.suspicious}, harmless ${domain.stats.harmless}, undetected ${domain.stats.undetected}`,
    `Репутация: ${domain.reputation}`,
    domain.maliciousVotes ? `Жалобы пользователей VT: ${domain.maliciousVotes}` : null,
    domain.detections?.length ? `Детекты: ${formatDetections(domain.detections)}` : null,
  ].filter(Boolean).join("\n");
}

function formatDetections(detections) {
  return detections
    .map((detection) => `${detection.engine}: ${detection.result ?? detection.category}`)
    .join("; ");
}

function serverStatusIcon(server) {
  if (server.lastStatus === "up") return "OK";
  if (server.lastStatus === "down") return "DOWN";
  if (server.confirmingOutage) return "CHECK";
  return "NEW";
}

function formatServerStatus(server) {
  if (server.lastStatus === "up") return "доступен";
  if (server.lastStatus === "down") return "недоступен";
  if (server.confirmingOutage) return "перепроверяется";
  return "неизвестен";
}

function formatPingResultStatus(status) {
  if (status === "up") return "доступен";
  if (status === "down") return "недоступен";
  if (status === "suspect") return "ошибка ping, идет перепроверка 10 минут";
  return status;
}

function formatDateTime(value) {
  return new Intl.DateTimeFormat("ru-RU", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Europe/Moscow",
  }).format(new Date(value));
}

function formatUserShort(user) {
  const username = user.username ? `@${user.username}` : "";
  const name = user.name || "без имени";
  return `${name} ${username}`.trim() || user.telegramId;
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function messageContent(message) {
  const text = (message.text ?? message.caption ?? "").trim();
  if (message.text) return { type: "text", text };
  const photo = message.photo?.at(-1);
  const file = photo || message.document || message.voice;
  if (!file?.file_id) return null;
  return { type: photo ? "photo" : message.document ? "document" : "voice", text,
    fileId: file.file_id, size: file.file_size || 0, name: message.document?.file_name || "" };
}

// Telegram permits up to 1024 UTF-16 code units in a media caption.
function broadcastContents(draft) {
  const attachments = draft.attachments.map((item) => ({ ...item }));
  if (draft.content.type !== "text") return { contents: [draft.content, ...attachments], separateText: false };
  const text = draft.content.text || "";
  if (!attachments.length) return { contents: text ? [draft.content] : [], separateText: false };
  const caption = [text, attachments[0].text].filter(Boolean).join("\n\n");
  if (caption.length <= 1024) {
    attachments[0].text = caption;
    return { contents: attachments, separateText: false };
  }
  return { contents: [...(text ? [draft.content] : []), ...attachments], separateText: Boolean(text) };
}
