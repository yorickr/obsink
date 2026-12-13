diesel::table! {
    devices (id) {
        id -> Text,
        name -> Text,
        method -> Text,
        pubkey -> Nullable<Text>,
        created -> BigInt,
        revoked -> Bool,
    }
}

diesel::table! {
    pairing (code_hash) {
        code_hash -> Text,
        expires -> BigInt,
    }
}

diesel::table! {
    vault (key) {
        #[sql_name = "k"]
        key -> Text,
        #[sql_name = "v"]
        value -> Text,
    }
}

diesel::table! {
    docseq (doc_id) {
        doc_id -> Text,
        seq -> BigInt,
    }
}

diesel::table! {
    updates (doc_id, seq) {
        doc_id -> Text,
        seq -> BigInt,
        data -> Binary,
        created -> BigInt,
    }
}

diesel::table! {
    snapshots (doc_id, upto) {
        doc_id -> Text,
        upto -> BigInt,
        data -> Binary,
        created -> BigInt,
    }
}

diesel::table! {
    files (file) {
        file -> Text,
        #[sql_name = "type"]
        kind -> Text,
        path_key -> Text,
        meta -> Text,
        blob -> Nullable<Text>,
        deleted -> Bool,
        rev -> BigInt,
    }
}

diesel::table! {
    blob_history (file, rev) {
        file -> Text,
        rev -> BigInt,
        blob -> Text,
        meta -> Text,
        created -> BigInt,
    }
}

diesel::table! {
    blobs (hash) {
        hash -> Text,
        size -> BigInt,
        created -> BigInt,
        unref_since -> Nullable<BigInt>,
    }
}

diesel::table! {
    audit (id) {
        id -> BigInt,
        time -> BigInt,
        device -> Text,
        kind -> Text,
        doc -> Nullable<Text>,
        seq -> Nullable<BigInt>,
        size -> Nullable<BigInt>,
        payload -> Nullable<Binary>,
    }
}

diesel::allow_tables_to_appear_in_same_query!(blob_history, blobs);
