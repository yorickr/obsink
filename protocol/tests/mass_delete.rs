use obsink_protocol::mass_delete::MassDeleteRule;
use obsink_protocol::testkit::load_vector;
use serde_json::Value;

fn rule(value: &Value) -> Option<MassDeleteRule> {
    let rule: MassDeleteRule = serde_json::from_value(value.clone()).ok()?;
    rule.validate().ok().map(|()| rule)
}

#[test]
fn mass_delete_vectors() {
    let vectors = load_vector("mass_delete.json");
    for case in vectors["cases"].as_array().unwrap() {
        let count = case["count"].as_u64().unwrap();
        let total = case["total"].as_u64().unwrap();
        let mass = rule(&case["rule"]).unwrap().is_mass_delete(count, total);
        assert_eq!(mass, case["mass"].as_bool().unwrap(), "{case}");
    }
    for invalid in vectors["invalidRules"].as_array().unwrap() {
        assert!(rule(invalid).is_none(), "{invalid}");
    }
}
