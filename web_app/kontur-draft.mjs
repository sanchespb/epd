export function assertDraftTransferAllowed({kind,content,recipientBoxId}) {
  if(kind!=="forwarding")return;
  if(!recipientBoxId?.trim())throw new Error("Для поручения не найден ящик ЭДО перевозчика. Обновите справочник ЭДО и проверьте выбранный ID.");
  const bytes=Buffer.from(content||"","base64");
  const encoding=/windows-1251/i.test(bytes.subarray(0,200).toString("ascii"))?"windows-1251":"utf-8";
  const xml=new TextDecoder(encoding).decode(bytes);
  if(!/<СодИнфКлнт[\s>]/u.test(xml)||/\sУИД_ПорЭксп\s*=/u.test(xml)){
    throw new Error("Для нового черновика нужен титул заказчика без УИД. Сформируйте поручение заново.");
  }
}

export function draftMessageToPost({fromBoxId, recipientBoxId, kind, content, format}) {
  assertDraftTransferAllowed({kind,content,recipientBoxId});
  return {
    FromBoxId: fromBoxId,
    ...(recipientBoxId ? {ToBoxId: recipientBoxId} : {}),
    IsDraft: true,
    StrictDraftValidation: kind === "forwarding",
    DocumentAttachments: [{SignedContent: {Content: content}, ...format}],
  };
}

export function savedDraftDocument(result, expectedRecipientBoxId = "") {
  const document = result?.Entities?.find(item => item.EntityType === "Attachment");
  if (!result?.MessageId || !document?.EntityId || !result.IsDraft) {
    throw new Error("Диадок не подтвердил создание черновика. Проверьте ответ API перед повторной отправкой.");
  }
  const normalizeBoxId = value => String(value || "").replace(/@diadoc\.ru$/i, "").replaceAll("-", "").toLowerCase();
  if (expectedRecipientBoxId && normalizeBoxId(result.ToBoxId) !== normalizeBoxId(expectedRecipientBoxId)) {
    throw new Error("Диадок сохранил черновик без выбранного ящика ЭДО перевозчика. Проверьте документ по ID операции.");
  }
  return document;
}
