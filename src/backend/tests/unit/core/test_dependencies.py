# Standard Libraries
from unittest.mock import patch

# Third-party Libraries
import pytest
from bson import ObjectId

# Local Libraries
from src.config import settings
from src.core.dependencies import get_current_user

USER_ID = ObjectId()
PROXY_URL = f"{settings.REDIRECT_URI}/api/v1/users/{USER_ID}/avatar"
GOOGLE_URL = "https://lh3.googleusercontent.com/a/example=s96-c"


@pytest.mark.parametrize("stored, expected", [
    (GOOGLE_URL, GOOGLE_URL),
    (f"avatars/{USER_ID}/avatar_1.png", PROXY_URL),
    ("iVBORw0KGgo=", PROXY_URL),
    (None, None),
    ("", None),
])
async def test_get_current_user_avatar(mock_db, stored, expected):
    mock_db.tbl_User.find_one.return_value = {"_id": USER_ID, "avatar": stored}

    with patch("src.core.dependencies.jwt_service.verify_token", return_value={"sub": str(USER_ID)}):
        user = await get_current_user(token="token", db=mock_db)

    assert user["avatar"] == expected
