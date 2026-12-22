//! Control API handler for `quota.pace` (read-only 7-day quota pace & attribution).

use serde_json::Value;

use crate::control::ControlError;
use crate::session::SessionManager;
use crate::status::usage::pace::QuotaPaceRange;

pub fn parse_range_param(params: &Value) -> Result<QuotaPaceRange, ControlError> {
    let raw = match params.get("range") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.as_str()),
        Some(_) => {
            return Err(ControlError::invalid(
                "range must be one of \"6h\", \"24h\", or \"7d\".",
            ));
        }
    };
    QuotaPaceRange::parse(raw).map_err(|error| ControlError::invalid(error.to_string()))
}

pub fn handle(manager: &SessionManager, params: Value) -> Result<Value, ControlError> {
    crate::sections_control::require_portfolio_enabled()?;
    let range = parse_range_param(&params)?;
    let snapshot = manager.quota_pace_snapshot(range);
    serde_json::to_value(snapshot).map_err(ControlError::internal)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parse_range_param_accepts_valid_ranges_and_rejects_invalid_ones() {
        assert_eq!(parse_range_param(&json!({})).unwrap(), QuotaPaceRange::SixHours);
        assert_eq!(parse_range_param(&json!({"range": null})).unwrap(), QuotaPaceRange::SixHours);
        assert_eq!(parse_range_param(&json!({"range": "6h"})).unwrap(), QuotaPaceRange::SixHours);
        assert_eq!(parse_range_param(&json!({"range": "24h"})).unwrap(), QuotaPaceRange::TwentyFourHours);
        assert_eq!(parse_range_param(&json!({"range": "7d"})).unwrap(), QuotaPaceRange::SevenDays);
        assert!(parse_range_param(&json!({"range": "30d"})).is_err());
        assert!(parse_range_param(&json!({"range": 24})).is_err());
    }
}
