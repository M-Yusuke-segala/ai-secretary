'use strict';
/**
 * 物件紹介メールの判定条件（1箇所で管理）
 *
 * - EXCLUDE_REAL_ESTATE: 通常のメール一覧・ブリーフィングから物件メールを除外する
 * - REAL_ESTATE_ONLY:    ディールスクリーナーが物件メールだけを取得する
 *
 * 従来は dispatcher.js と briefing.js に同じクエリが重複定義されていたため、
 * ここに集約した。条件を変えるときはこのファイルだけを編集すること。
 */

const SUBJECT_TERMS =
  '物件紹介 OR 新着物件 OR 物件情報 OR 不動産情報 OR 賃貸物件 OR 売買物件 OR マンション情報' +
  ' OR "物件のご紹介" OR "新着のご案内" OR "おすすめ物件" OR "物件特集" OR テラスハウス' +
  ' OR アパート OR 利回り OR 満室 OR 空室 OR 戸数 OR 収益物件 OR 投資物件';

const FROM_TERMS =
  'kenbiya.com OR homes.co.jp OR toushi.homes.co.jp OR suumo.jp OR athome.co.jp OR chintai.com OR realestate';

const EXCLUDE_REAL_ESTATE = `-subject:(${SUBJECT_TERMS}) -from:(${FROM_TERMS})`;

// Gmailの {A B} はOR検索: 件名または差出人のどちらかが物件系なら対象
const REAL_ESTATE_ONLY = `{subject:(${SUBJECT_TERMS}) from:(${FROM_TERMS})}`;

module.exports = { EXCLUDE_REAL_ESTATE, REAL_ESTATE_ONLY };
