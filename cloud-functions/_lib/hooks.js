export async function postSave(comment, pComment) {
  const authorEmail = process.env.AUTHOR_EMAIL;
  const siteName = process.env.SITE_NAME || '我的博客';
  const siteUrl = process.env.SITE_URL || 'https://example.com';
  const webhookUrl = process.env.WEBHOOK_URL;
  const webhookToken = process.env.WEBHOOK_TOKEN;

  if (!webhookUrl || !webhookToken) {
    console.warn('Webhook 通知配置不完整，跳过发送');
    return;
  }

  if (authorEmail && comment?.mail === authorEmail) {
    return;
  }

  let message = `💬 ${siteName} 有新评论啦\n`;
  message += `${comment.nick} 评论道:\n`;
  message += `${comment.comment}\n`;
  message += `邮箱: ${comment.mail}\n`;
  message += `状态: ${comment.status || 'approved'}\n`;
  message += `仅供评论预览，查看完整内容:\n`;
  message += `${siteUrl}${comment.url}`;

  if (pComment) {
    message = `💬 ${siteName} 有新回复啦\n`;
    message += `${comment.nick} 回复 ${pComment.nick} 说:\n`;
    message += `${comment.comment}\n`;
    message += `邮箱: ${comment.mail}\n`;
    message += `状态: ${comment.status || 'approved'}\n`;
    message += `仅供评论预览，查看完整内容:\n`;
    message += `${siteUrl}${comment.url}`;
  }

  const payload = {
    message,
  };

  try {
    const response = await fetch(webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        xapitoken: webhookToken,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000),
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error(`Webhook 请求失败 (${response.status}):`, errorText);
    } else {
      console.log('Webhook 通知发送成功');
    }
  } catch (error) {
    console.error('Webhook 发送异常:', error?.message || String(error));
  }
}

export async function avatarUrl(comment) {
  const reg = new RegExp('(\\d+)@qq\\.com$', 'i');
  const mail = comment?.mail;

  if (mail && reg.test(mail)) {
    const qqNumber = mail.replace(/@qq\.com/i, '').toLowerCase();
    return 'https://q1.qlogo.cn/headimg_dl?dst_uin=' + qqNumber + '&spec=4';
  }
}
